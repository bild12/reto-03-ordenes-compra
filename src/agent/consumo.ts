// Tope global diario de tokens, persistido en out/consumo-diario.json: un reinicio del servidor
// (o de la instancia en el hosting) no vuelve el contador a cero.
import { readFileSync } from "node:fs"
import { mkdir } from "node:fs/promises"
import { join } from "node:path"
import { claveArchivo, enSeriePorClave, escribirAtomico, esNoExiste } from "../concurrencia.ts"

type Estado = { dia: string; tokens: number }

export class ConsumoDiario {
  private estado: Estado
  private readonly archivo: string

  constructor(directorio: string, private readonly tope: number, private readonly hoy: () => string = () => new Date().toISOString().slice(0, 10)) {
    this.archivo = join(directorio, "out", "consumo-diario.json")
    this.estado = this.leer()
  }

  private leer(): Estado {
    let texto: string
    try {
      texto = readFileSync(this.archivo, "utf8")
    } catch (error) {
      if (esNoExiste(error)) return { dia: this.hoy(), tokens: 0 }
      return this.cerrado("no se pudo leer")
    }
    try {
      const guardado = JSON.parse(texto) as Partial<Estado>
      if (typeof guardado.dia === "string" && typeof guardado.tokens === "number" && Number.isFinite(guardado.tokens)) return { dia: guardado.dia, tokens: guardado.tokens }
    } catch {
      // cae al cierre seguro de abajo
    }
    return this.cerrado("está dañado")
  }

  /** Falla cerrado: un contador ilegible NO se toma como "0 gastado" (eso reabriría el tope y el gasto).
   *  Se considera el tope del día agotado hasta que el día cambie o se corrija/borre el archivo. */
  private cerrado(motivo: string): Estado {
    console.warn(`⚠️ ${this.archivo} ${motivo}: se asume el tope diario agotado hasta que cambie el día o se corrija el archivo.`)
    return { dia: this.hoy(), tokens: this.tope }
  }

  private vigente(): Estado {
    if (this.estado.dia !== this.hoy()) this.estado = { dia: this.hoy(), tokens: 0 }
    return this.estado
  }

  alcanzado(): boolean {
    return this.vigente().tokens >= this.tope
  }

  async sumar(tokens: number): Promise<void> {
    // La suma en memoria es síncrona (atómica en el event loop). La escritura se serializa y serializa
    // el estado vigente al momento de escribir: dos sumas simultáneas nunca dejan en disco el valor menor.
    this.vigente().tokens += tokens
    await enSeriePorClave(claveArchivo(this.archivo), async () => {
      await mkdir(join(this.archivo, ".."), { recursive: true })
      await escribirAtomico(this.archivo, JSON.stringify(this.estado))
    })
  }

  get tokens(): number {
    return this.vigente().tokens
  }
}
