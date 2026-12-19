// Concurrencia: solicitudes simultáneas (Promise.all) sobre los puntos que leen → validan → escriben.
// Cada prueba reproduce un escenario del diagnóstico y fija el comportamiento corregido.
import { afterAll, beforeEach, describe, expect, test } from "bun:test"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { ejecutarTurno } from "../src/agent/ciclo.ts"
import { ConsumoDiario } from "../src/agent/consumo.ts"
import { AlmacenSesiones, type Sesion } from "../src/agent/sesiones.ts"
import { enSeriePorClave, LimiteConcurrencia } from "../src/concurrencia.ts"
import { ErrorProveedor, type ProveedorLLM, type RespuestaModelo } from "../src/llm/adapter.ts"
import { ejecutarHerramienta } from "../src/tools/registro.ts"
import { crearDirectorioPrueba, limpiarDirectorio } from "./ayuda.ts"

const directorio = await crearDirectorioPrueba()
beforeEach(() => limpiarDirectorio(directorio))
afterAll(() => limpiarDirectorio(directorio, true))

const esperar = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
const datos = (salida: string): Record<string, unknown> => (JSON.parse(salida) as { data?: Record<string, unknown> }).data ?? {}

async function leerLineas(ruta: string): Promise<string[]> {
  return (await readFile(join(directorio, ruta), "utf8")).split("\n").filter(Boolean)
}

describe("enSeriePorClave", () => {
  test("misma clave en orden de llegada sin solaparse; claves distintas en paralelo; un error no bloquea la cola", async () => {
    const eventos: string[] = []
    let activasA = 0
    let maxA = 0
    const tareaA = (i: number) => enSeriePorClave("A", async () => {
      activasA++
      maxA = Math.max(maxA, activasA)
      eventos.push(`A${i}`)
      await esperar(5)
      activasA--
      if (i === 1) throw new Error("falla A1")
      return i
    })
    const resultados = await Promise.allSettled([tareaA(0), tareaA(1), tareaA(2), enSeriePorClave("B", async () => { eventos.push("B"); return -1 })])
    expect(maxA).toBe(1)
    expect(eventos.filter((e) => e.startsWith("A"))).toEqual(["A0", "A1", "A2"])
    // B no espera a la cola de A.
    expect(eventos.indexOf("B")).toBeLessThan(eventos.indexOf("A1"))
    expect(resultados.map((r) => r.status)).toEqual(["fulfilled", "rejected", "fulfilled", "fulfilled"])
  })
})

describe("oc_crear simultáneo", () => {
  test("dos sesiones creando la misma solicitud a la vez: una sola OC, la otra idempotente, sin doble 'creada'", async () => {
    const [a, b] = await Promise.all(["sesion-a", "sesion-b"].map((sessionId) =>
      ejecutarHerramienta("oc_crear", { caso: "sol-001" }, { directory: directorio, sessionId })))
    expect(a?.ok && b?.ok).toBe(true)
    const respuestas = [datos(a?.salida ?? "{}"), datos(b?.salida ?? "{}")]
    expect(respuestas.map((r) => r["idempotente"]).sort()).toEqual([false, true])
    expect(respuestas[0]?.["numero_oc"]).toBe(respuestas[1]?.["numero_oc"])

    expect(await leerLineas("out/sap/ordenes.jsonl")).toHaveLength(1)
    const csv = await leerLineas("out/control.csv")
    expect(csv.filter((l) => l.startsWith("solicitud_id,"))).toHaveLength(1)
    expect(csv.filter((l) => l.includes(",creada,"))).toHaveLength(1)
    expect(csv.filter((l) => l.includes(",idempotente,"))).toHaveLength(1)
  })

  test("ráfaga de 18 creaciones (6 casos × 3 sesiones): numeración única, una OC por solicitud, un solo encabezado", async () => {
    const casos = ["sol-001", "sol-002", "sol-003", "sol-004", "sol-005", "sol-006"]
    await Promise.all(casos.flatMap((caso) => [0, 1, 2].map((i) =>
      ejecutarHerramienta("oc_crear", { caso, confirmado: true }, { directory: directorio, sessionId: `rafaga-${i}`, confirmados: casos }))))

    const ordenes = (await leerLineas("out/sap/ordenes.jsonl")).map((l) => JSON.parse(l) as { numero_oc: string; solicitud_id: string })
    // sol-002 (RC1) y sol-003 (RC2) están bloqueadas; las otras 4 se crean exactamente una vez.
    expect(ordenes).toHaveLength(4)
    expect(new Set(ordenes.map((o) => o.solicitud_id)).size).toBe(4)
    expect(ordenes.map((o) => o.numero_oc).sort()).toEqual(["4500000001", "4500000002", "4500000003", "4500000004"])

    const csv = await leerLineas("out/control.csv")
    expect(csv.filter((l) => l.startsWith("solicitud_id,"))).toHaveLength(1)
    expect(csv[0]?.startsWith("solicitud_id,")).toBe(true)
    expect(csv.filter((l) => l.includes(",creada,"))).toHaveLength(4)
    expect(csv.filter((l) => l.includes(",idempotente,"))).toHaveLength(8)
  })

  test("un registro de OCs dañado falla de forma segura: no reinicia la numeración ni duplica", async () => {
    await mkdir(join(directorio, "out", "sap"), { recursive: true })
    const danado = '{"numero_oc":"4500000001","solicitud_id":"SOL-2026-001"}\n{"numero_oc":"45000'
    await writeFile(join(directorio, "out", "sap", "ordenes.jsonl"), danado, "utf8")
    const r = await ejecutarHerramienta("oc_crear", { caso: "sol-001" }, { directory: directorio, sessionId: "x" })
    expect(r.ok).toBe(false)
    expect(r.resumen).toContain("dañado")
    expect(await readFile(join(directorio, "out", "sap", "ordenes.jsonl"), "utf8")).toBe(danado)
  })
})

describe("tope diario con turnos simultáneos", () => {
  const sesion = (id: string): Sesion => ({ id, creada: "", mensajes: [], historial: [], pendientes: [], tokens: 0, ocupada: false })

  /** Modelo falso que, sin tope, haría 2 llamadas de 300 tokens por turno. */
  function modelo(contador: { llamadas: number }): ProveedorLLM {
    return {
      nombre: "falso",
      modelo: "falso",
      async enviar(mensajes): Promise<RespuestaModelo> {
        contador.llamadas++
        await esperar(10)
        const yaUsoHerramienta = mensajes.some((m) => m.rol === "resultados")
        return yaUsoHerramienta
          ? { texto: "listo", llamadas: [], uso: { entrada: 300, salida: 0 } }
          : { texto: "", llamadas: [{ id: `l-${contador.llamadas}`, nombre: "oc_leer_paquete", argumentos: { caso: "sol-001" } }], uso: { entrada: 300, salida: 0 } }
      },
    }
  }

  test("10 turnos a la vez no pueden pasar el control y gastar después: el exceso queda acotado a una llamada por turno", async () => {
    const consumo = new ConsumoDiario(directorio, 1000, () => "2026-12-18")
    const contador = { llamadas: 0 }
    const opciones = { directorio, maxIteraciones: 5, maxTokensSesion: 1_000_000, presupuesto: consumo }
    const turnos = await Promise.all(Array.from({ length: 10 }, (_, i) => ejecutarTurno(sesion(`tope-${i}`), "Procesa sol-001", modelo(contador), opciones)))

    // Sin el control por llamada serían 10 turnos × 2 llamadas × 300 = 6000 tokens.
    expect(consumo.tokens).toBeLessThanOrEqual(1000 + 10 * 300)
    expect(contador.llamadas).toBeLessThan(20)
    expect(turnos.some((t) => t.reply.includes("tope diario"))).toBe(true)

    // Con el tope alcanzado, un turno nuevo no llama al modelo.
    const antes = contador.llamadas
    const tarde = await ejecutarTurno(sesion("tope-tarde"), "hola", modelo(contador), opciones)
    expect(contador.llamadas).toBe(antes)
    expect(tarde.reply).toContain("tope diario")
  })

  test("50 sumas simultáneas: el archivo persistido coincide con el total en memoria", async () => {
    const consumo = new ConsumoDiario(directorio, 1_000_000, () => "2026-12-18")
    await Promise.all(Array.from({ length: 50 }, () => consumo.sumar(7)))
    expect(consumo.tokens).toBe(350)
    const disco = JSON.parse(await readFile(join(directorio, "out", "consumo-diario.json"), "utf8")) as { tokens: number }
    expect(disco.tokens).toBe(350)
    expect(new ConsumoDiario(directorio, 1_000_000, () => "2026-12-18").tokens).toBe(350)
  })
})

describe("persistencia de sesiones", () => {
  test("25 guardados simultáneos de la misma sesión: JSON válido y queda el último pedido", async () => {
    const almacen = new AlmacenSesiones(directorio)
    const base = await almacen.obtener("sesion-concurrente")
    // Historial grande para que cada escritura no sea trivial.
    const historial = Array.from({ length: 300 }, () => ({ rol: "usuario" as const, texto: "x".repeat(400), ts: "" }))
    await Promise.all(Array.from({ length: 25 }, (_, i) => almacen.guardar({ ...base, tokens: i, historial: historial.slice(0, 300 - i) })))
    const disco = JSON.parse(await readFile(join(directorio, "out", "sesiones", "sesion-concurrente.json"), "utf8")) as Sesion
    expect(disco.tokens).toBe(24)
    expect(disco.historial).toHaveLength(276)
    expect(disco.ocupada).toBe(false)
  })

  test("dos cargas simultáneas del mismo id comparten el objeto: el candado 'ocupada' es único", async () => {
    const almacen = new AlmacenSesiones(directorio)
    const [a, b] = await Promise.all([almacen.obtener("sesion-compartida"), almacen.obtener("sesion-compartida")])
    expect(a).toBe(b)
  })
})

describe("cupo global de turnos", () => {
  test("15 requests simultáneas con cupo 10: entran exactamente 10 y el cupo se libera al salir", () => {
    const limite = new LimiteConcurrencia(10)
    const admitidas = Array.from({ length: 15 }, () => limite.entrar()).filter(Boolean)
    expect(admitidas).toHaveLength(10)
    expect(limite.entrar()).toBe(false)
    limite.salir()
    expect(limite.entrar()).toBe(true)
    for (let i = 0; i < 20; i++) limite.salir()
    expect(limite.activos).toBe(0)
  })
})

describe("cliente desconectado", () => {
  const sesion = (): Sesion => ({ id: "desconectada", creada: "", mensajes: [], historial: [], pendientes: [], tokens: 0, ocupada: false })
  const opciones = { directorio, maxIteraciones: 5, maxTokensSesion: 1_000_000 }

  test("con la señal ya abortada no se llama al modelo", async () => {
    let llamadas = 0
    const llm: ProveedorLLM = { nombre: "x", modelo: "x", async enviar() { llamadas++; return { texto: "no", llamadas: [], uso: { entrada: 1, salida: 1 } } } }
    const control = new AbortController()
    control.abort()
    const turno = await ejecutarTurno(sesion(), "hola", llm, { ...opciones, senal: control.signal })
    expect(llamadas).toBe(0)
    expect(turno.reply).toContain("Turno cancelado")
  })

  test("si se desconecta durante el turno, la llamada en curso se cancela y no hay más iteraciones", async () => {
    let llamadas = 0
    const control = new AbortController()
    const llm: ProveedorLLM = {
      nombre: "x",
      modelo: "x",
      async enviar(_m, _h, senal): Promise<RespuestaModelo> {
        llamadas++
        if (llamadas === 1) return { texto: "", llamadas: [{ id: "l1", nombre: "oc_leer_paquete", argumentos: { caso: "sol-001" } }], uso: { entrada: 1, salida: 1 } }
        // Segunda llamada: queda colgada hasta que el cliente se desconecta.
        await new Promise((_, rechazar) => senal?.addEventListener("abort", () => rechazar(new ErrorProveedor("La llamada al modelo se canceló porque el cliente se desconectó."))))
        return { texto: "inalcanzable", llamadas: [], uso: { entrada: 1, salida: 1 } }
      },
    }
    const turno = ejecutarTurno(sesion(), "Procesa sol-001", llm, { ...opciones, senal: control.signal })
    await esperar(50)
    control.abort()
    const r = await turno
    expect(llamadas).toBe(2)
    expect(r.reply).toContain("cliente se desconectó")
    expect(r.toolCalls.map((t) => t.nombre)).toEqual(["oc_leer_paquete"])
  })
})

describe("expulsión de sesiones inactivas", () => {
  test("las inactivas salen de memoria y se recargan de disco intactas; una ocupada nunca se expulsa", async () => {
    let reloj = 0
    const almacen = new AlmacenSesiones(directorio, 60_000, () => reloj)
    const vieja = await almacen.obtener("sesion-vieja")
    vieja.tokens = 42
    await almacen.guardar(vieja)
    const ocupada = await almacen.obtener("sesion-ocupada")
    ocupada.ocupada = true

    reloj = 61_000 + 1
    const nueva = await almacen.obtener("sesion-nueva")
    expect(almacen.enMemoria).toBe(2) // nueva + ocupada
    expect(await almacen.obtener("sesion-ocupada")).toBe(ocupada)

    const recargada = await almacen.obtener("sesion-vieja")
    expect(recargada).not.toBe(vieja)
    expect(recargada.tokens).toBe(42)
    expect(nueva.tokens).toBe(0)
  })

  test("una recarga justo después de un guardado lee el estado completo, no un archivo a medias", async () => {
    let reloj = 0
    const almacen = new AlmacenSesiones(directorio, 1, () => reloj)
    const s = await almacen.obtener("sesion-recarga")
    const guardado = almacen.guardar({ ...s, tokens: 7, historial: Array.from({ length: 2000 }, () => ({ rol: "usuario" as const, texto: "y".repeat(300), ts: "" })) })
    reloj = 10
    const recarga = almacen.obtener("otra").then(() => almacen.obtener("sesion-recarga"))
    await guardado
    const leida = await recarga
    expect(leida.tokens).toBe(7)
    expect(leida.historial).toHaveLength(2000)
  })
})
