// Sesiones en memoria con respaldo en archivo (out/sesiones/<id>.json). Sin base de datos.
import { mkdir, readFile } from "node:fs/promises"
import { join } from "node:path"
import { claveArchivo, enSeriePorClave, escribirAtomico, esNoExiste } from "../concurrencia.ts"
import type { Mensaje } from "../llm/adapter.ts"
import type { LlamadaVisible } from "./ciclo.ts"

export type EntradaHistorial = {
  rol: "usuario" | "asistente"
  texto: string
  ts: string
  toolCalls?: LlamadaVisible[]
  needsConfirmation?: boolean
}

export type Sesion = {
  id: string
  creada: string
  mensajes: Mensaje[]
  historial: EntradaHistorial[]
  pendientes: string[]
  tokens: number
  ocupada: boolean
}

export const PATRON_SESION = /^[A-Za-z0-9_-]{6,64}$/

/** La sesión existe en disco pero no se pudo leer o está dañada. NO se confunde con "sesión nueva":
 *  empezar de cero y guardar encima destruiría el historial, los pendientes de confirmación y el conteo de tokens. */
export class ErrorAlmacenamiento extends Error {}

export class AlmacenSesiones {
  private readonly sesiones = new Map<string, Sesion>()
  /** Cargas en curso: dos requests simultáneos con el mismo id comparten el mismo objeto Sesion. */
  private readonly cargando = new Map<string, Promise<Sesion>>()

  /** Último acceso por sesión en memoria: las inactivas se expulsan (siguen en disco) y la RAM no crece sin tope. */
  private readonly ultimoUso = new Map<string, number>()

  /** `inactividadMs`: una sesión no ocupada sin uso por más de este tiempo sale de memoria. Debe ser mucho
   *  mayor que el instante entre `obtener` y `ocupada = true` (síncrono en el servidor). */
  constructor(private readonly directorio: string, private readonly inactividadMs = 30 * 60_000, private readonly ahora: () => number = Date.now) {}

  private ruta(id: string): string {
    return join(this.directorio, "out", "sesiones", `${id}.json`)
  }

  /** Lectura bajo el mismo candado que `guardar`: nunca lee un archivo a medio escribir. */
  private leerDisco(id: string): Promise<string> {
    const ruta = this.ruta(id)
    return enSeriePorClave(claveArchivo(ruta), () => readFile(ruta, "utf8"))
  }

  /** Se recorre el Map como mucho una vez por intervalo: no en cada petición (O(n) por request). */
  private ultimaPurga = Number.NEGATIVE_INFINITY

  private expulsarInactivas(): void {
    if (this.ahora() - this.ultimaPurga < Math.min(60_000, this.inactividadMs)) return
    this.ultimaPurga = this.ahora()
    const limite = this.ahora() - this.inactividadMs
    for (const [id, sesion] of this.sesiones) {
      if (!sesion.ocupada && (this.ultimoUso.get(id) ?? 0) < limite) {
        this.sesiones.delete(id)
        this.ultimoUso.delete(id)
      }
    }
  }

  get enMemoria(): number {
    return this.sesiones.size
  }

  obtener(id: string): Promise<Sesion> {
    this.expulsarInactivas()
    const enMemoria = this.sesiones.get(id)
    if (enMemoria) {
      this.ultimoUso.set(id, this.ahora())
      return Promise.resolve(enMemoria)
    }
    const enCurso = this.cargando.get(id)
    if (enCurso) return enCurso
    const carga = this.cargar(id).finally(() => this.cargando.delete(id))
    this.cargando.set(id, carga)
    return carga
  }

  /** null solo si el archivo no existe (ENOENT); cualquier otro fallo lanza ErrorAlmacenamiento. */
  private async leerSesion(id: string): Promise<Sesion | null> {
    let texto: string
    try {
      texto = await this.leerDisco(id)
    } catch (error) {
      if (esNoExiste(error)) return null
      throw new ErrorAlmacenamiento(`no se pudo leer la sesión ${id} del disco`)
    }
    try {
      const guardada = JSON.parse(texto) as Sesion
      if (typeof guardada !== "object" || guardada === null || !Array.isArray(guardada.mensajes)) throw new Error("forma inválida")
      return guardada
    } catch {
      throw new ErrorAlmacenamiento(`la sesión ${id} está dañada en disco; abre una sesión nueva`)
    }
  }

  private async cargar(id: string): Promise<Sesion> {
    const guardada = await this.leerSesion(id)
    const sesion: Sesion = guardada
      ? { ...guardada, ocupada: false }
      : { id, creada: new Date().toISOString(), mensajes: [], historial: [], pendientes: [], tokens: 0, ocupada: false }
    this.sesiones.set(id, sesion)
    this.ultimoUso.set(id, this.ahora())
    return sesion
  }

  async existe(id: string): Promise<Sesion | null> {
    if (this.sesiones.has(id)) return this.sesiones.get(id) ?? null
    return this.leerSesion(id)
  }

  async guardar(sesion: Sesion): Promise<void> {
    const ruta = this.ruta(sesion.id)
    if (this.sesiones.get(sesion.id) === sesion) this.ultimoUso.set(sesion.id, this.ahora())
    // La foto se toma y se encola de forma síncrona: los guardados de una misma sesión se escriben en
    // el orden en que se pidieron, sin intercalarse, y en disco queda siempre el último.
    const contenido = JSON.stringify({ ...sesion, ocupada: false })
    await enSeriePorClave(claveArchivo(ruta), async () => {
      await mkdir(join(this.directorio, "out", "sesiones"), { recursive: true })
      await escribirAtomico(ruta, contenido)
    })
  }
}
