// Capa HTTP (src/app.ts) con app.fetch, sin red ni modelo real: validación, autenticación, códigos de estado,
// concurrencia (409/503/429), liberación de candados, desconexión del cliente y confirmación de punta a punta.
import { afterAll, beforeEach, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Hono } from "hono"
import { ConsumoDiario } from "../src/agent/consumo.ts"
import { AlmacenSesiones } from "../src/agent/sesiones.ts"
import { crearApp, type DependenciasApp } from "../src/app.ts"
import { LimiteConcurrencia } from "../src/concurrencia.ts"
import { ErrorProveedor, type LlamadaHerramienta, type ProveedorLLM, type RespuestaModelo } from "../src/llm/adapter.ts"
import { crearDirectorioPrueba, limpiarDirectorio } from "./ayuda.ts"

const directorio = await crearDirectorioPrueba()
beforeEach(() => limpiarDirectorio(directorio))
afterAll(() => limpiarDirectorio(directorio, true))

const DIA = () => "2026-12-19"

type Puerta = { promesa: Promise<void>; abrir: () => void }
function puerta(): Puerta {
  let abrir = () => {}
  const promesa = new Promise<void>((r) => { abrir = r })
  return { promesa, abrir }
}

async function hasta(condicion: () => boolean, ms = 3000): Promise<void> {
  const inicio = performance.now()
  while (!condicion()) {
    if (performance.now() - inicio > ms) throw new Error("tiempo agotado esperando la condición")
    await new Promise((r) => setTimeout(r, 2))
  }
}

/** Modelo falso: responde "hola"; opcionalmente espera una puerta (y se cancela con la señal). Cuenta concurrencia. */
function llmFalso(espera?: Puerta, guion?: LlamadaHerramienta[][]) {
  const estado = { llamadas: 0, enVuelo: 0, maxEnVuelo: 0, señales: [] as (AbortSignal | undefined)[] }
  let paso = 0
  const llm: ProveedorLLM = {
    nombre: "falso",
    modelo: "falso",
    async enviar(_mensajes, _herramientas, senal): Promise<RespuestaModelo> {
      estado.llamadas++
      estado.enVuelo++
      estado.maxEnVuelo = Math.max(estado.maxEnVuelo, estado.enVuelo)
      estado.señales.push(senal)
      try {
        if (espera) {
          await Promise.race([
            espera.promesa,
            new Promise<never>((_, rechazar) => senal?.addEventListener("abort", () => rechazar(new ErrorProveedor("La llamada al modelo se canceló porque el cliente se desconectó.")))),
          ])
        }
        const llamadas = guion?.[paso++] ?? []
        return { texto: llamadas.length ? "" : "hola", llamadas, uso: { entrada: 10, salida: 5 } }
      } finally {
        estado.enVuelo--
      }
    },
  }
  return { llm, estado }
}

type Montaje = { app: Hono; sesiones: AlmacenSesiones; consumo: ConsumoDiario; turnos: LimiteConcurrencia }
function montar(opciones: { llm?: ProveedorLLM | null; maxTurnos?: number; tope?: number; clave?: string; dir?: string; sesiones?: AlmacenSesiones } = {}): Montaje {
  const dir = opciones.dir ?? directorio
  const sesiones = opciones.sesiones ?? new AlmacenSesiones(dir)
  const consumo = new ConsumoDiario(dir, opciones.tope ?? 1_000_000, DIA)
  const turnos = new LimiteConcurrencia(opciones.maxTurnos ?? 10)
  const deps: DependenciasApp = {
    directorio: dir,
    llm: opciones.llm === undefined ? llmFalso().llm : opciones.llm,
    errorConfiguracion: "Falta ANTHROPIC_API_KEY en el entorno del servidor.",
    sesiones,
    consumo,
    turnos,
    config: { proveedor: "anthropic", modelo: "modelo-x", claveAcceso: opciones.clave ?? "", maxIteraciones: 5, maxTokensSesion: 1_000_000 },
  }
  return { app: crearApp(deps), sesiones, consumo, turnos }
}

const url = (ruta: string) => `http://localhost${ruta}`
function post(app: Hono, cuerpo: unknown, cabeceras: Record<string, string> = {}, signal?: AbortSignal): Promise<Response> {
  const body = typeof cuerpo === "string" ? cuerpo : JSON.stringify(cuerpo)
  return Promise.resolve(app.fetch(new Request(url("/api/chat"), { method: "POST", headers: { "content-type": "application/json", ...cabeceras }, body, ...(signal ? { signal } : {}) })))
}
const get = (app: Hono, ruta: string, cabeceras: Record<string, string> = {}): Promise<Response> =>
  Promise.resolve(app.fetch(new Request(url(ruta), { headers: cabeceras })))
const json = async (r: Response): Promise<Record<string, unknown>> => (await r.json()) as Record<string, unknown>

describe("GET /api/health", () => {
  test("informa proveedor y modelo sin exponer claves", async () => {
    const { app } = montar({ clave: "secreta-123" })
    const r = await get(app, "/api/health")
    expect(r.status).toBe(200)
    const cuerpo = await json(r)
    expect(cuerpo).toEqual({ ok: true, provider: "anthropic", model: "modelo-x", requiere_clave_acceso: true })
    expect(JSON.stringify(cuerpo)).not.toContain("secreta-123")
  })

  test("sin modelo configurado: ok=false y el motivo", async () => {
    const { app } = montar({ llm: null })
    const cuerpo = await json(await get(app, "/api/health"))
    expect(cuerpo["ok"]).toBe(false)
    expect(cuerpo["error"]).toContain("ANTHROPIC_API_KEY")
  })
})

describe("POST /api/chat · validación de entrada", () => {
  test.each([
    ["mensaje vacío", { message: "   " }, "el mensaje está vacío"],
    ["mensaje de más de 4000 caracteres", { message: "x".repeat(4001) }, "supera 4000"],
    ["sessionId con caracteres inválidos", { message: "hola", sessionId: "../../etc" }, ""],
    ["sessionId demasiado corto", { message: "hola", sessionId: "abc" }, ""],
    ["confirmar con formato inválido", { message: "hola", confirmar: ["SOL 004; DROP"] }, ""],
    ["confirmar con más de 20 casos", { message: "hola", confirmar: Array.from({ length: 21 }, (_, i) => `sol-${i}`) }, ""],
    ["sin mensaje", {}, ""],
  ])("%s → 400", async (_nombre, cuerpo, fragmento) => {
    const { app, turnos } = montar()
    const r = await post(app, cuerpo)
    expect(r.status).toBe(400)
    const c = await json(r)
    expect(c["ok"]).toBe(false)
    if (fragmento) expect(String(c["error"])).toContain(fragmento)
    expect(turnos.activos).toBe(0)
  })

  test("JSON inválido y cuerpo vacío → 400, sin lanzar", async () => {
    const { app } = montar()
    expect((await post(app, "{no es json")).status).toBe(400)
    expect((await post(app, "")).status).toBe(400)
  })

  test("sin modelo configurado → 503 con el motivo", async () => {
    const { app } = montar({ llm: null })
    const r = await post(app, { message: "hola" })
    expect(r.status).toBe(503)
    expect(String((await json(r))["error"])).toContain("ANTHROPIC_API_KEY")
  })
})

describe("autenticación con ACCESS_KEY", () => {
  test.each([
    ["sin cabecera", {}],
    ["clave incorrecta de la misma longitud", { "x-access-key": "clave-malaX" }],
    ["clave incorrecta de otra longitud", { "x-access-key": "x" }],
    ["clave vacía", { "x-access-key": "" }],
  ])("%s → 401 en chat y en sesiones; health sigue abierto", async (_n, cabeceras) => {
    const { app } = montar({ clave: "clave-bueno" })
    expect((await post(app, { message: "hola" }, cabeceras)).status).toBe(401)
    expect((await get(app, "/api/sessions/sesion-uno", cabeceras)).status).toBe(401)
    expect((await get(app, "/api/health", cabeceras)).status).toBe(200)
  })

  test("la clave correcta pasa; sin ACCESS_KEY configurada no se exige nada", async () => {
    const conClave = montar({ clave: "clave-bueno" })
    expect((await post(conClave.app, { message: "hola" }, { "x-access-key": "clave-bueno" })).status).toBe(200)
    const sinClave = montar()
    expect((await post(sinClave.app, { message: "hola" })).status).toBe(200)
  })
})

describe("POST /api/chat · flujo normal y estado de sesión", () => {
  test("responde, persiste la sesión y GET /api/sessions/:id expone solo lo público", async () => {
    const { app, turnos } = montar()
    const r = await post(app, { message: "hola", sessionId: "sesion-publica" })
    expect(r.status).toBe(200)
    const c = await json(r)
    expect(c["ok"]).toBe(true)
    expect(c["sessionId"]).toBe("sesion-publica")
    expect(c["reply"]).toBe("hola")
    expect(turnos.activos).toBe(0)

    const s = await get(app, "/api/sessions/sesion-publica")
    expect(s.status).toBe(200)
    const cuerpo = await json(s)
    expect(Object.keys(cuerpo).sort()).toEqual(["creada", "historial", "ok", "pendientes", "sessionId", "tokens"])
    expect(cuerpo["tokens"]).toBe(15)
    expect((cuerpo["historial"] as { rol: string }[]).map((h) => h.rol)).toEqual(["usuario", "asistente"])
    // El estado interno (mensajes crudos del modelo, candado) nunca sale por la API.
    expect(JSON.stringify(cuerpo)).not.toContain("ocupada")
    expect(JSON.stringify(cuerpo)).not.toContain("mensajes")
  })

  test("sin sessionId genera uno nuevo y lo devuelve", async () => {
    const { app } = montar()
    const c = await json(await post(app, { message: "hola" }))
    expect(String(c["sessionId"])).toMatch(/^[0-9a-f-]{36}$/)
  })

  test("GET /api/sessions/:id: 400 con id inválido y 404 si no existe", async () => {
    const { app } = montar()
    expect((await get(app, "/api/sessions/abc")).status).toBe(400)
    expect((await get(app, "/api/sessions/no-existe-123")).status).toBe(404)
  })

  test("una sesión persistida se recarga tras 'reiniciar' el servidor (nuevo almacén, mismo out/)", async () => {
    const primero = montar()
    await post(primero.app, { message: "hola", sessionId: "sesion-reinicio" })
    const segundo = montar() // almacén nuevo: lee de disco
    const cuerpo = await json(await get(segundo.app, "/api/sessions/sesion-reinicio"))
    expect(cuerpo["tokens"]).toBe(15)
    const r = await json(await post(segundo.app, { message: "otra vez", sessionId: "sesion-reinicio" }))
    expect((r["uso"] as { tokens_sesion: number }).tokens_sesion).toBe(30)
  })

  test("GET / sirve el front", async () => {
    const dir = await mkdtemp(join(tmpdir(), "reto03-web-"))
    try {
      await mkdir(join(dir, "web"), { recursive: true })
      await writeFile(join(dir, "web", "index.html"), "<!doctype html><title>front</title>", "utf8")
      const r = await get(montar({ dir }).app, "/")
      expect(r.status).toBe(200)
      expect(r.headers.get("content-type")).toContain("text/html")
      expect(await r.text()).toContain("<title>front</title>")
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe("tope diario (429)", () => {
  test("con el tope alcanzado responde 429 y no llama al modelo ni toma cupo", async () => {
    const { llm, estado } = llmFalso()
    const { app, consumo, turnos } = montar({ llm, tope: 100 })
    await consumo.sumar(100)
    const r = await post(app, { message: "hola" })
    expect(r.status).toBe(429)
    expect(String((await json(r))["error"])).toContain("tope diario")
    expect(estado.llamadas).toBe(0)
    expect(turnos.activos).toBe(0)
  })

  test("el consumo se descuenta por llamada y queda persistido", async () => {
    const { app, consumo } = montar({ tope: 1_000_000 })
    await post(app, { message: "hola" })
    expect(consumo.tokens).toBe(15)
    const disco = JSON.parse(await readFile(join(directorio, "out", "consumo-diario.json"), "utf8")) as { tokens: number }
    expect(disco.tokens).toBe(15)
  })
})

describe("concurrencia: 409 de sesión ocupada y 503 de cupo", () => {
  test("dos pestañas con la misma sesión: una procesa y la otra recibe 409; después la sesión vuelve a estar libre", async () => {
    const espera = puerta()
    const { llm, estado } = llmFalso(espera)
    const { app, turnos, sesiones } = montar({ llm })
    const primera = post(app, { message: "uno", sessionId: "sesion-doble" })
    await hasta(() => estado.llamadas === 1)

    const segunda = await post(app, { message: "dos", sessionId: "sesion-doble" })
    expect(segunda.status).toBe(409)
    expect(String((await json(segunda))["error"])).toContain("procesando otro mensaje")
    expect(turnos.activos).toBe(1) // el 409 no retiene cupo

    espera.abrir()
    expect((await primera).status).toBe(200)
    expect(turnos.activos).toBe(0)
    expect((await sesiones.obtener("sesion-doble")).ocupada).toBe(false)
    expect((await post(app, { message: "tres", sessionId: "sesion-doble" })).status).toBe(200)
    expect(estado.llamadas).toBe(2) // el rechazado nunca llegó al modelo
  })

  test("cupo global lleno → 503 con Retry-After, y se libera al terminar", async () => {
    const espera = puerta()
    const { llm, estado } = llmFalso(espera)
    const { app, turnos } = montar({ llm, maxTurnos: 2 })
    const a = post(app, { message: "a", sessionId: "sesion-a-1" })
    const b = post(app, { message: "b", sessionId: "sesion-b-1" })
    await hasta(() => estado.llamadas === 2)

    const c = await post(app, { message: "c", sessionId: "sesion-c-1" })
    expect(c.status).toBe(503)
    expect(c.headers.get("retry-after")).toBe("5")
    expect(String((await json(c))["error"])).toContain("máximo de turnos simultáneos")
    expect(turnos.activos).toBe(2)

    espera.abrir()
    expect([(await a).status, (await b).status]).toEqual([200, 200])
    expect(turnos.activos).toBe(0)
    expect((await post(app, { message: "c", sessionId: "sesion-c-1" })).status).toBe(200)
  })

  test("las peticiones rechazadas por cupo no dejan sesiones fantasma en memoria", async () => {
    const espera = puerta()
    const { llm, estado } = llmFalso(espera)
    const { app, sesiones } = montar({ llm, maxTurnos: 1 })
    const activa = post(app, { message: "a", sessionId: "sesion-activa" })
    await hasta(() => estado.llamadas === 1)
    const antes = sesiones.enMemoria
    for (let i = 0; i < 25; i++) expect((await post(app, { message: "x", sessionId: `fantasma-${i}-xyz` })).status).toBe(503)
    expect(sesiones.enMemoria).toBe(antes)
    espera.abrir()
    await activa
  })

  test("ráfaga de 40 sesiones con cupo 10: nunca más de 10 turnos a la vez, ninguno se pierde y no quedan candados", async () => {
    const espera = puerta()
    const { llm, estado } = llmFalso(espera)
    const { app, turnos, sesiones } = montar({ llm, maxTurnos: 10 })
    const respuestas = Array.from({ length: 40 }, (_, i) => post(app, { message: "hola", sessionId: `rafaga-${String(i).padStart(2, "0")}-s` }))
    await hasta(() => estado.llamadas === 10)
    espera.abrir()
    const estados = (await Promise.all(respuestas)).map((r) => r.status)
    expect(estado.maxEnVuelo).toBe(10)
    expect(estados.filter((s) => s === 200)).toHaveLength(10)
    expect(estados.filter((s) => s === 503)).toHaveLength(30)
    expect(turnos.activos).toBe(0)
    for (let i = 0; i < 40; i++) {
      const s = await sesiones.existe(`rafaga-${String(i).padStart(2, "0")}-s`)
      if (s) expect(s.ocupada).toBe(false)
    }
  })
})

describe("liberación de candados ante fallos", () => {
  test("error interno en el turno → respuesta controlada y se libera sesión y cupo", async () => {
    // Un directorio sin agent/prompt.md hace fallar ejecutarTurno al armar el prompt de sistema.
    const vacio = await mkdtemp(join(tmpdir(), "reto03-vacio-"))
    try {
      const { app, turnos, sesiones } = montar({ dir: vacio })
      const r = await post(app, { message: "hola", sessionId: "sesion-rota" })
      expect(r.status).toBe(200)
      const c = await json(r)
      expect(String(c["reply"])).toContain("error interno")
      expect(turnos.activos).toBe(0)
      expect((await sesiones.obtener("sesion-rota")).ocupada).toBe(false)
    } finally {
      await rm(vacio, { recursive: true, force: true })
    }
  })

  test("el modelo falla: el turno responde con el error del proveedor y la sesión sigue usable", async () => {
    const { llm } = llmFalso()
    const roto: ProveedorLLM = { ...llm, async enviar() { throw new ErrorProveedor("El proveedor del modelo devolvió un error (500).") } }
    const { app, turnos } = montar({ llm: roto })
    const c = await json(await post(app, { message: "hola", sessionId: "sesion-modelo-roto" }))
    expect(String(c["reply"])).toContain("devolvió un error (500)")
    expect(turnos.activos).toBe(0)
  })

  test("un fallo inesperado fuera del turno devuelve JSON 500 y libera el cupo", async () => {
    const { app, turnos, sesiones } = montar()
    sesiones.obtener = () => Promise.reject(new Error("disco lleno"))
    const r = await post(app, { message: "hola", sessionId: "sesion-explota" })
    expect(r.status).toBe(500)
    expect(await json(r)).toEqual({ ok: false, error: "error interno del servidor" })
    expect(turnos.activos).toBe(0)
  })

  test("sesión dañada en disco: 503 claro, el archivo NO se sobrescribe y el cupo se libera", async () => {
    await mkdir(join(directorio, "out", "sesiones"), { recursive: true })
    const ruta = join(directorio, "out", "sesiones", "sesion-danada.json")
    await writeFile(ruta, '{"id":"sesion-danada","mensajes":[', "utf8")
    const { app, turnos } = montar()
    const r = await post(app, { message: "hola", sessionId: "sesion-danada" })
    expect(r.status).toBe(503)
    expect(String((await json(r))["error"])).toContain("dañada")
    expect(turnos.activos).toBe(0)
    expect(await readFile(ruta, "utf8")).toBe('{"id":"sesion-danada","mensajes":[')
    expect((await get(app, "/api/sessions/sesion-danada")).status).toBe(503)
  })
})

describe("desconexión del cliente", () => {
  test("al abortar la petición se cancela la llamada al modelo, el turno termina y se liberan sesión y cupo", async () => {
    const espera = puerta() // el modelo nunca responde por sí mismo
    const { llm, estado } = llmFalso(espera)
    const { app, turnos, sesiones } = montar({ llm })
    const control = new AbortController()
    const respuesta = post(app, { message: "hola", sessionId: "sesion-desconecta" }, {}, control.signal)
    await hasta(() => estado.llamadas === 1)
    expect(estado.señales[0]?.aborted).toBe(false)

    control.abort()
    const r = await respuesta
    expect(estado.señales[0]?.aborted).toBe(true)
    expect(String((await json(r))["reply"])).toContain("cancel")
    expect(turnos.activos).toBe(0)
    expect((await sesiones.obtener("sesion-desconecta")).ocupada).toBe(false)
    // La sesión queda utilizable de inmediato (no responde 409 hasta que termine un turno huérfano).
    const siguiente = montar({ sesiones })
    expect((await post(siguiente.app, { message: "otra", sessionId: "sesion-desconecta" })).status).toBe(200)
  })

  test("la llamada fallida por desconexión descuenta una estimación del tope diario", async () => {
    const espera = puerta()
    const { llm, estado } = llmFalso(espera)
    const { app, consumo } = montar({ llm })
    const control = new AbortController()
    const respuesta = post(app, { message: "hola", sessionId: "sesion-estimada" }, {}, control.signal)
    await hasta(() => estado.llamadas === 1)
    control.abort()
    await respuesta
    expect(consumo.tokens).toBeGreaterThan(1000) // prompt de sistema + herramientas ≫ 0
  })
})

describe("confirmación humana de punta a punta por HTTP", () => {
  const llamada = (nombre: string, argumentos: Record<string, unknown>, id: string): LlamadaHerramienta => ({ id, nombre, argumentos })

  test("validar deja pendiente; el botón (confirmar) crea la OC; el texto informativo no confirma", async () => {
    const { llm } = llmFalso(undefined, [
      [llamada("oc_validar", { caso: "sol-004" }, "v1")], [], // turno 1: valida y responde
      [llamada("oc_crear", { caso: "sol-004", confirmado: true }, "c1")], [], // turno 2 (texto informativo): intenta crear
      [llamada("oc_crear", { caso: "sol-004", confirmado: true }, "c2")], [], // turno 3 (botón): crea
    ])
    const { app } = montar({ llm })
    const sessionId = "sesion-confirma"

    const t1 = await json(await post(app, { message: "Procesa sol-004", sessionId }))
    expect(t1["needsConfirmation"]).toBe(true)
    expect(t1["pendientes"]).toEqual(["sol-004"])

    // "Sí, explícame…" tiene palabra de afirmación pero pide información: no confirma nada.
    const t2 = await json(await post(app, { message: "Sí, explícame las excepciones", sessionId }))
    expect(t2["confirmados"]).toEqual([])
    const crear2 = (t2["toolCalls"] as { nombre: string; ok: boolean; nota?: string }[]).find((t) => t.nombre === "oc_crear")
    expect(crear2?.ok).toBe(false)
    expect(crear2?.nota).toContain("ignoró confirmado=true")
    expect(t2["pendientes"]).toEqual(["sol-004"])

    const t3 = await json(await post(app, { message: "Confirmo sol-004, créala.", confirmar: ["sol-004"], sessionId }))
    expect(t3["confirmados"]).toEqual(["sol-004"])
    expect(t3["needsConfirmation"]).toBe(false)
    expect((t3["toolCalls"] as { ok: boolean }[]).at(-1)?.ok).toBe(true)
    const ordenes = (await readFile(join(directorio, "out", "sap", "ordenes.jsonl"), "utf8")).split("\n").filter(Boolean)
    expect(ordenes).toHaveLength(1)
    expect((await json(await get(app, `/api/sessions/${sessionId}`)))["pendientes"]).toEqual([])
  })
})
