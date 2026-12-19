// Adaptador del modelo (src/llm/anthropic.ts) contra un servidor HTTP falso (ANTHROPIC_BASE_URL): conversión de
// mensajes, uso reportado, caché de prompt, mapeo de errores a mensajes legibles, reintentos y cancelación.
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { ErrorProveedor, type DefinicionHerramienta, type Mensaje } from "../src/llm/adapter.ts"
import { ProveedorAnthropic } from "../src/llm/anthropic.ts"

type Peticion = { cuerpo: Record<string, unknown>; cabeceras: Headers }
let servidor: ReturnType<typeof Bun.serve> | null = null
let peticiones: Peticion[] = []
const baseOriginal = process.env["ANTHROPIC_BASE_URL"]

/** Levanta el servidor falso y apunta el SDK a él. `manejador` decide la respuesta de cada petición (n = 1, 2…). */
function falso(manejador: (n: number, req: Request) => Response | Promise<Response>): void {
  peticiones = []
  servidor = Bun.serve({
    port: 0,
    async fetch(req) {
      const cuerpo = (await req.json().catch(() => ({}))) as Record<string, unknown>
      peticiones.push({ cuerpo, cabeceras: req.headers })
      return manejador(peticiones.length, req)
    },
  })
  process.env["ANTHROPIC_BASE_URL"] = `http://127.0.0.1:${servidor.port}`
}

beforeEach(() => { peticiones = [] })
afterEach(() => {
  servidor?.stop(true)
  servidor = null
  if (baseOriginal === undefined) delete process.env["ANTHROPIC_BASE_URL"]
  else process.env["ANTHROPIC_BASE_URL"] = baseOriginal
})

const mensajeOk = (extra: Record<string, unknown> = {}) => ({
  id: "msg_1",
  type: "message",
  role: "assistant",
  model: "modelo-x",
  content: [{ type: "text", text: "hola" }],
  stop_reason: "end_turn",
  stop_sequence: null,
  usage: { input_tokens: 10, output_tokens: 5 },
  ...extra,
})
const ok = (extra?: Record<string, unknown>) => Response.json(mensajeOk(extra))
/** Error de la API; `retry-after-ms` acelera los reintentos del SDK para no alargar la prueba. */
const error = (estado: number, tipo: string, reintentar: boolean) =>
  Response.json({ type: "error", error: { type: tipo, message: `fallo ${estado}` } }, { status: estado, headers: { "retry-after-ms": "1", "x-should-retry": String(reintentar) } })

const proveedor = (timeoutMs = 5000) => new ProveedorAnthropic("clave-de-prueba", "modelo-x", timeoutMs)
const herramientas: DefinicionHerramienta[] = [
  { nombre: "oc_validar", descripcion: "valida", esquema: { type: "object", properties: { caso: { type: "string" } } } },
  { nombre: "oc_crear", descripcion: "crea", esquema: { type: "object", properties: {} } },
]
const saludo: Mensaje[] = [{ rol: "sistema", texto: "Eres un asistente." }, { rol: "usuario", texto: "hola" }]

describe("configuración", () => {
  test("sin clave lanza ErrorProveedor con un mensaje accionable", () => {
    expect(() => new ProveedorAnthropic("", "modelo-x", 1000)).toThrow(ErrorProveedor)
    expect(() => new ProveedorAnthropic("", "modelo-x", 1000)).toThrow("ANTHROPIC_API_KEY")
  })
})

describe("respuesta correcta", () => {
  test("devuelve texto, llamadas a herramientas y el uso (entrada incluye caché creada y leída)", async () => {
    falso(() => ok({
      content: [{ type: "text", text: "Validando" }, { type: "tool_use", id: "tu_1", name: "oc_validar", input: { caso: "sol-001" } }],
      stop_reason: "tool_use",
      usage: { input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 100, cache_read_input_tokens: 50 },
    }))
    const r = await proveedor().enviar(saludo, herramientas)
    expect(r.texto).toBe("Validando")
    expect(r.llamadas).toEqual([{ id: "tu_1", nombre: "oc_validar", argumentos: { caso: "sol-001" } }])
    expect(r.uso).toEqual({ entrada: 160, salida: 5, cache_leido: 50 })
  })

  test("sin caché en la respuesta: cache_leido = 0 y la entrada es solo input_tokens", async () => {
    falso(() => ok())
    const r = await proveedor().enviar(saludo, herramientas)
    expect(r.uso).toEqual({ entrada: 10, salida: 5, cache_leido: 0 })
    expect(r.llamadas).toEqual([])
  })
})

describe("petición enviada al proveedor", () => {
  test("modelo, límite de tokens, clave y caché de prompt en sistema y última herramienta", async () => {
    falso(() => ok())
    await proveedor().enviar(saludo, herramientas)
    const { cuerpo, cabeceras } = peticiones[0] as Peticion
    expect(cuerpo["model"]).toBe("modelo-x")
    expect(cuerpo["max_tokens"]).toBe(4096)
    expect(cabeceras.get("authorization")).toBe("Bearer clave-de-prueba") // el SDK 1.x autentica con Bearer
    expect(cuerpo["system"]).toEqual([{ type: "text", text: "Eres un asistente.", cache_control: { type: "ephemeral" } }])
    const tools = cuerpo["tools"] as { name: string; cache_control?: unknown; input_schema: { type: string } }[]
    expect(tools.map((t) => t.name)).toEqual(["oc_validar", "oc_crear"])
    expect(tools[0]?.cache_control).toBeUndefined()
    expect(tools[1]?.cache_control).toEqual({ type: "ephemeral" })
    expect(tools.every((t) => t.input_schema.type === "object")).toBe(true)
  })

  test("convierte la conversación: usuario, asistente con tool_use, resultados y asistente sin texto", async () => {
    falso(() => ok())
    const conversacion: Mensaje[] = [
      { rol: "sistema", texto: "S" },
      { rol: "usuario", texto: "Procesa sol-001" },
      { rol: "asistente", texto: "", llamadas: [{ id: "tu_9", nombre: "oc_validar", argumentos: { caso: "sol-001" } }] },
      { rol: "resultados", resultados: [{ id: "tu_9", nombre: "oc_validar", contenido: '{"ok":true}' }] },
      { rol: "asistente", texto: "", llamadas: [] },
      { rol: "usuario", texto: "gracias" },
    ]
    await proveedor().enviar(conversacion, herramientas)
    const mensajes = (peticiones[0] as Peticion).cuerpo["messages"] as { role: string; content: Record<string, unknown>[] }[]
    expect(mensajes.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant", "user"])
    expect(mensajes[1]?.content).toEqual([{ type: "tool_use", id: "tu_9", name: "oc_validar", input: { caso: "sol-001" } }])
    expect(mensajes[2]?.content).toEqual([{ type: "tool_result", tool_use_id: "tu_9", content: '{"ok":true}' }])
    expect(mensajes[3]?.content).toEqual([{ type: "text", text: "(sin texto)" }]) // la API rechaza contenido vacío
  })
})

describe("errores → mensajes legibles, sin filtrar claves ni trazas", () => {
  test("401: clave inválida, sin reintentos", async () => {
    falso(() => error(401, "authentication_error", false))
    const intento = proveedor().enviar(saludo, herramientas)
    await expect(intento).rejects.toThrow("La clave del proveedor no es válida")
    expect(peticiones).toHaveLength(1)
  })

  test("429: se reintenta una vez y luego informa límite de solicitudes", async () => {
    falso(() => error(429, "rate_limit_error", true))
    await expect(proveedor().enviar(saludo, herramientas)).rejects.toThrow("limitó las solicitudes")
    expect(peticiones).toHaveLength(2) // maxRetries: 1
  })

  test("429 transitorio: el reintento tiene éxito y el usuario no ve el error", async () => {
    falso((n) => (n === 1 ? error(429, "rate_limit_error", true) : ok()))
    const r = await proveedor().enviar(saludo, herramientas)
    expect(r.texto).toBe("hola")
    expect(peticiones).toHaveLength(2)
  })

  test("500: se reintenta una vez y reporta el código", async () => {
    falso(() => error(500, "api_error", true))
    await expect(proveedor().enviar(saludo, herramientas)).rejects.toThrow("devolvió un error (500)")
    expect(peticiones).toHaveLength(2)
  })

  test("400: error del cliente, sin reintentos", async () => {
    falso(() => error(400, "invalid_request_error", false))
    await expect(proveedor().enviar(saludo, herramientas)).rejects.toThrow("devolvió un error (400)")
    expect(peticiones).toHaveLength(1)
  })

  test("el mensaje de error nunca contiene la clave ni el cuerpo crudo del proveedor", async () => {
    falso(() => error(500, "api_error", false))
    const e = await proveedor().enviar(saludo, herramientas).catch((x: unknown) => x as Error)
    expect(e).toBeInstanceOf(ErrorProveedor)
    expect((e as Error).message).not.toContain("clave-de-prueba")
    expect((e as Error).message).not.toContain("fallo 500")
  })

  test("timeout: el servidor no responde a tiempo", async () => {
    falso(async () => {
      await new Promise((r) => setTimeout(r, 400))
      return ok()
    })
    await expect(proveedor(60).enviar(saludo, herramientas)).rejects.toThrow("no respondió a tiempo")
  })

  test("conexión rechazada (servidor caído): mensaje de red, no 'error (sin código)'", async () => {
    falso(() => ok())
    servidor?.stop(true) // el puerto queda cerrado; process.env sigue apuntando a él
    const e = await proveedor().enviar(saludo, herramientas).catch((x: unknown) => x as Error)
    expect(e).toBeInstanceOf(ErrorProveedor)
    expect((e as Error).message).toContain("conectar con el proveedor")
    expect((e as Error).message).not.toContain("sin código")
  })
})

describe("cancelación (cliente desconectado)", () => {
  test("abortar la señal cancela la llamada en curso, sin reintentar, con un mensaje claro", async () => {
    falso(async () => {
      await new Promise((r) => setTimeout(r, 1500))
      return ok()
    })
    const control = new AbortController()
    const inicio = performance.now()
    const intento = proveedor(10_000).enviar(saludo, herramientas, control.signal)
    setTimeout(() => control.abort(), 50)
    await expect(intento).rejects.toThrow("se canceló porque el cliente se desconectó")
    expect(performance.now() - inicio).toBeLessThan(1000) // no esperó a la respuesta lenta
    expect(peticiones).toHaveLength(1)
  })

  test("una señal ya abortada ni siquiera llega a enviar la petición", async () => {
    falso(() => ok())
    const control = new AbortController()
    control.abort()
    await expect(proveedor().enviar(saludo, herramientas, control.signal)).rejects.toThrow("se canceló")
    expect(peticiones).toHaveLength(0)
  })
})
