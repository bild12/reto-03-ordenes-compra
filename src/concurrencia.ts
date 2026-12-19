// Exclusión mutua por clave dentro del proceso. Bun/Node ejecutan en un solo hilo, pero dos requests
// se intercalan en cada `await`: leer → validar → escribir deja de ser atómico. Las tareas con la misma
// clave corren en orden de llegada; claves distintas corren en paralelo. No es reentrante: una tarea no
// debe pedir su propia clave. Orden de adquisición en el proyecto: oc_crear → archivo → cola del SAP mock.
// Alcance: un solo proceso. Con varias instancias, la garantía debe vivir en un almacén compartido.
import { rename, rm, writeFile } from "node:fs/promises"
import { resolve } from "node:path"

const colas = new Map<string, Promise<void>>()

export function enSeriePorClave<T>(clave: string, tarea: () => Promise<T>): Promise<T> {
  const previa = colas.get(clave) ?? Promise.resolve()
  const resultado = previa.then(tarea)
  const cola = resultado.then(() => undefined, () => undefined)
  colas.set(clave, cola)
  // Sin fuga: la clave se libera cuando termina la última tarea encolada.
  void cola.then(() => {
    if (colas.get(clave) === cola) colas.delete(clave)
  })
  return resultado
}

/** Diagnóstico: claves con tareas pendientes o en curso. Vuelve a 0 cuando todo termina (el mapa no crece). */
export function clavesActivas(): number {
  return colas.size
}

/** Semáforo no bloqueante: acota los turnos simultáneos de todo el servidor. `entrar` evalúa y reserva
 *  en el mismo paso síncrono (sin await entre medio), así dos requests no pueden tomar el último cupo. */
export class LimiteConcurrencia {
  private enCurso = 0
  constructor(readonly maximo: number) {}

  entrar(): boolean {
    if (this.enCurso >= this.maximo) return false
    this.enCurso++
    return true
  }

  salir(): void {
    this.enCurso = Math.max(0, this.enCurso - 1)
  }

  get activos(): number {
    return this.enCurso
  }
}

export function claveArchivo(ruta: string): string {
  return `archivo:${resolve(ruta)}`
}

/** Escritura atómica: se escribe un temporal en el mismo directorio y se renombra sobre el destino. Un corte
 *  (o un lector concurrente de otro proceso) ve el archivo anterior completo o el nuevo completo, nunca uno
 *  truncado. Debe llamarse dentro de la cola de su archivo (enSeriePorClave(claveArchivo(ruta), ...)). */
export async function escribirAtomico(ruta: string, contenido: string | Uint8Array): Promise<void> {
  const temporal = `${ruta}.${process.pid}.tmp`
  try {
    await writeFile(temporal, contenido)
    // En Windows el rename puede fallar un instante si un antivirus o el indexador tienen el destino abierto.
    for (let intento = 1; ; intento++) {
      try {
        await rename(temporal, ruta)
        return
      } catch (error) {
        const codigo = (error as { code?: string }).code
        if (intento >= 5 || (codigo !== "EPERM" && codigo !== "EBUSY" && codigo !== "EACCES")) throw error
        await new Promise((r) => setTimeout(r, 20 * intento))
      }
    }
  } catch (error) {
    await rm(temporal, { force: true }).catch(() => undefined)
    throw error
  }
}

/** Escritura atómica serializada por ruta: dos escrituras del mismo archivo no se intercalan y queda la última pedida. */
export function escribirEnSerie(ruta: string, contenido: string | Uint8Array): Promise<void> {
  return enSeriePorClave(claveArchivo(ruta), () => escribirAtomico(ruta, contenido))
}

/** ENOENT = el archivo no existe (caso normal); cualquier otro error es un fallo real que no debe confundirse con "vacío". */
export function esNoExiste(error: unknown): boolean {
  return (error as { code?: string } | null)?.code === "ENOENT"
}
