// Frente web (web/index.html) ejecutado en happy-dom con un fetch simulado: doble envío, conservación del texto y del
// panel de confirmación cuando el servidor rechaza (400/401/409/429/503/no JSON/red) e historial independiente de /api/health.
import { afterEach, describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { Window, type Document, type HTMLElement, type HTMLFormElement, type HTMLTextAreaElement } from "happy-dom"

const HTML = readFileSync(join(import.meta.dir, "..", "web", "index.html"), "utf8")
const SCRIPT = /<script>([\s\S]*?)<\/script>/.exec(HTML)?.[1] ?? ""
const MARCADO = HTML.replace(/<script>[\s\S]*?<\/script>/, "")
if (!SCRIPT) throw new Error("no se encontró el <script> de web/index.html")

type Respuesta = { status?: number; json?: unknown; texto?: string; red?: boolean; demora?: Promise<void> }
type Llamada = { url: string; metodo: string; cuerpo: Record<string, unknown> | null; clave: string | null }

const ventanas: Window[] = []
afterEach(async () => {
  for (const w of ventanas.splice(0)) await w.happyDOM.close()
})

const tick = (ms = 0) => new Promise<void>((r) => setTimeout(r, ms))
async function hasta(cond: () => boolean, ms = 1500): Promise<void> {
  const fin = Date.now() + ms
  while (!cond()) {
    if (Date.now() > fin) throw new Error("condición no cumplida a tiempo")
    await tick(5)
  }
}

interface Pagina {
  w: Window
  doc: Document
  llamadas: Llamada[]
  escribir(texto: string): void
  enviarForm(): void
  mensajes(): string[]
  errores(): string[]
  paneles(): number
  botonesConfirmar(): string[]
}

/** Carga la página con `fetch` simulado. `rutas` decide la respuesta por método+ruta; cada llamada se registra. */
async function abrir(rutas: (l: Llamada) => Respuesta | Promise<Respuesta>, opciones: { almacen?: Record<string, string> } = {}): Promise<Pagina> {
  const w = new Window({ url: "http://localhost:3000/", settings: { disableJavaScriptEvaluation: false, disableErrorCapturing: false } })
  ventanas.push(w)
  const llamadas: Llamada[] = []
  for (const [k, v] of Object.entries(opciones.almacen ?? {})) w.localStorage.setItem(k, v)
  ;(w as unknown as { prompt: () => string }).prompt = () => ""
  ;(w as unknown as { fetch: unknown }).fetch = async (url: string, init?: { method?: string; body?: string; headers?: Record<string, string> }) => {
    const l: Llamada = { url, metodo: init?.method ?? "GET", cuerpo: init?.body ? JSON.parse(init.body) : null, clave: init?.headers?.["x-access-key"] ?? null }
    llamadas.push(l)
    const r = await rutas(l)
    if (r.demora) await r.demora
    if (r.red) throw new TypeError("fallo de red")
    const status = r.status ?? 200
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => (r.texto !== undefined ? JSON.parse(r.texto) : r.json),
    }
  }
  w.scrollTo = () => undefined
  // happy-dom no ejecuta los <script> en línea que llegan por document.write: se separa el marcado y se evalúa
  // el script de la página dentro de la ventana, que es lo mismo que haría el navegador al terminar de pintar el DOM.
  w.document.write(MARCADO)
  w.eval(SCRIPT)
  await tick(20)
  const doc: Document = w.document
  const entrada = doc.getElementById("entrada") as HTMLTextAreaElement
  return {
    w, doc, llamadas,
    escribir: (t) => { entrada.value = t },
    enviarForm: () => { (doc.getElementById("form") as HTMLFormElement).dispatchEvent(new w.Event("submit", { cancelable: true })) },
    mensajes: () => [...doc.querySelectorAll(".msg.user .bubble")].map((e) => e.textContent ?? ""),
    errores: () => [...doc.querySelectorAll(".bubble.error")].map((e) => e.textContent ?? ""),
    paneles: () => doc.querySelectorAll(".confirm").length,
    botonesConfirmar: () => [...doc.querySelectorAll(".confirm button[data-caso]")].map((b) => (b as HTMLElement).dataset.caso ?? ""),
  }
}

const salud = { ok: true, provider: "anthropic", model: "claude-test", requiere_clave_acceso: false }
const respuestaBot = (extra: Record<string, unknown> = {}) => ({ ok: true, reply: "Listo", toolCalls: [], needsConfirmation: false, pendientes: [], ...extra })
const base = (l: Llamada): Respuesta | null => (l.url === "/api/health" ? { json: salud } : l.url.startsWith("/api/sessions/") ? { status: 404, json: { ok: false } } : null)
const entradaDe = (p: Pagina) => p.doc.getElementById("entrada") as HTMLTextAreaElement

describe("web: envío de mensajes", () => {
  test("un mensaje correcto se pinta una vez, vacía el cuadro y envía sessionId + message", async () => {
    const p = await abrir((l) => base(l) ?? { json: respuestaBot() })
    p.escribir("Valida sol-001")
    p.enviarForm()
    await hasta(() => p.doc.querySelectorAll(".msg.bot").length === 1)
    const chat = p.llamadas.filter((l) => l.url === "/api/chat")
    expect(chat).toHaveLength(1)
    expect(chat[0]?.cuerpo).toMatchObject({ message: "Valida sol-001" })
    expect(typeof chat[0]?.cuerpo?.sessionId).toBe("string")
    expect(p.mensajes()).toEqual(["Valida sol-001"])
    expect(entradaDe(p).value).toBe("")
    expect(entradaDe(p).disabled).toBe(false)
  })

  test("doble envío (Enter + clic + chip) mientras hay uno en curso: solo sale UNA petición", async () => {
    let liberar!: () => void
    const demora = new Promise<void>((r) => { liberar = r })
    const p = await abrir((l) => base(l) ?? { json: respuestaBot(), demora })
    p.escribir("Valida sol-001")
    p.enviarForm()
    p.enviarForm()
    p.escribir("otro texto")
    p.enviarForm()
    ;(p.doc.querySelector("#sugerencias .chip") as HTMLElement | null)?.click()
    await tick(20)
    expect(p.llamadas.filter((l) => l.url === "/api/chat")).toHaveLength(1)
    expect(entradaDe(p).disabled).toBe(true)
    liberar()
    await hasta(() => p.doc.querySelectorAll(".msg.bot").length === 1)
    expect(p.llamadas.filter((l) => l.url === "/api/chat")).toHaveLength(1)
  })

  test("los botones de confirmación envían 'Confirmo <caso>' con el arreglo `confirmar` y no se pueden pulsar dos veces", async () => {
    let n = 0
    const p = await abrir((l) => {
      const b = base(l)
      if (b) return b
      n++
      return n === 1
        ? { json: respuestaBot({ needsConfirmation: true, pendientes: ["sol-001", "sol-004"] }) }
        : { json: respuestaBot() }
    })
    p.escribir("Valida todo")
    p.enviarForm()
    await hasta(() => p.paneles() === 1)
    expect(p.botonesConfirmar()).toEqual(["sol-001", "sol-004"])
    const boton = p.doc.querySelector('.confirm button[data-caso="sol-004"]') as HTMLElement
    boton.click()
    boton.click()
    await hasta(() => p.llamadas.filter((l) => l.url === "/api/chat").length >= 2)
    await tick(20)
    const chat = p.llamadas.filter((l) => l.url === "/api/chat")
    expect(chat).toHaveLength(2)
    expect(chat[1]?.cuerpo).toMatchObject({ message: "Confirmo sol-004, créala.", confirmar: ["sol-004"] })
  })
})

describe("web: errores del servidor no pierden el texto ni la confirmación pendiente", () => {
  const casos: [string, Respuesta][] = [
    ["409 sesión ocupada", { status: 409, json: { ok: false, error: "la sesión está ocupada" } }],
    ["429 tope diario", { status: 429, json: { ok: false, error: "tope diario alcanzado" } }],
    ["503 sin cupo", { status: 503, json: { ok: false, error: "servidor ocupado" } }],
    ["400 solicitud inválida", { status: 400, json: { ok: false, error: "mensaje vacío" } }],
    ["500 con cuerpo que no es JSON", { status: 500, texto: "<html>Bad gateway</html>" }],
    ["fallo de red", { red: true }],
  ]
  test.each(casos)("%s: se muestra el error, el texto vuelve al cuadro y no queda burbuja fantasma", async (_n, respuesta) => {
    const p = await abrir((l) => base(l) ?? respuesta)
    p.escribir("Crea la OC de sol-001")
    p.enviarForm()
    await hasta(() => p.errores().length === 1)
    expect(entradaDe(p).value).toBe("Crea la OC de sol-001")
    expect(p.mensajes()).toEqual([])
    expect(entradaDe(p).disabled).toBe(false)
  })

  test("una respuesta que no es JSON se explica con el código HTTP (no como 'sin conexión')", async () => {
    const p = await abrir((l) => base(l) ?? { status: 502, texto: "<html>Bad gateway</html>" })
    p.escribir("hola")
    p.enviarForm()
    await hasta(() => p.errores().length === 1)
    expect(p.errores()[0]).toContain("HTTP 502")
    expect(p.errores()[0]).not.toContain("No hay conexión")
  })

  test("401: pide la clave, conserva el texto y el reintento usa la clave nueva", async () => {
    let clave = ""
    const p = await abrir((l) => base(l) ?? (l.clave === "secreta" ? { json: respuestaBot() } : { status: 401, json: { ok: false, error: "no autorizado" } }))
    ;(p.w as unknown as { prompt: () => string }).prompt = () => { clave = "secreta"; return clave }
    p.escribir("hola")
    p.enviarForm()
    await hasta(() => p.errores().length === 1)
    expect(entradaDe(p).value).toBe("hola")
    expect(clave).toBe("secreta")
    p.enviarForm()
    await hasta(() => p.doc.querySelectorAll(".msg.bot .bubble:not(.error)").length === 1)
    expect(p.llamadas.filter((l) => l.url === "/api/chat").at(-1)?.clave).toBe("secreta")
  })

  test("si el envío falla, el panel de confirmación vuelve a aparecer con los mismos casos", async () => {
    let n = 0
    const p = await abrir((l) => {
      const b = base(l)
      if (b) return b
      n++
      return n === 1
        ? { json: respuestaBot({ needsConfirmation: true, pendientes: ["sol-001"] }) }
        : { status: 409, json: { ok: false, error: "la sesión está ocupada" } }
    })
    p.escribir("Valida sol-001")
    p.enviarForm()
    await hasta(() => p.paneles() === 1)
    p.escribir("Confirmo, créala")
    p.enviarForm()
    await hasta(() => p.errores().length === 1)
    expect(p.paneles()).toBe(1)
    expect(p.botonesConfirmar()).toEqual(["sol-001"])
    expect(entradaDe(p).value).toBe("Confirmo, créala")
  })

  test("si el envío tiene éxito, el panel anterior se retira (no se acumulan paneles)", async () => {
    let n = 0
    const p = await abrir((l) => {
      const b = base(l)
      if (b) return b
      n++
      return { json: respuestaBot(n === 1 ? { needsConfirmation: true, pendientes: ["sol-001"] } : {}) }
    })
    p.escribir("uno"); p.enviarForm()
    await hasta(() => p.paneles() === 1)
    p.escribir("dos"); p.enviarForm()
    await hasta(() => p.doc.querySelectorAll(".msg.bot").length === 2)
    expect(p.paneles()).toBe(0)
  })
})

describe("web: historial de la sesión", () => {
  const sesion = {
    ok: true, sessionId: "x", creada: "t", tokens: 1, pendientes: ["sol-004"],
    historial: [
      { rol: "usuario", texto: "Valida sol-004" },
      { rol: "agente", texto: "Necesita confirmación", toolCalls: [], needsConfirmation: true },
    ],
  }

  test("se recupera el historial y el panel de pendientes de la sesión guardada", async () => {
    const p = await abrir((l) => (l.url === "/api/health" ? { json: salud } : { json: sesion }), { almacen: { "oc-session": "sesion-guardada" } })
    await hasta(() => p.mensajes().length === 1)
    expect(p.mensajes()).toEqual(["Valida sol-004"])
    expect(p.botonesConfirmar()).toEqual(["sol-004"])
    expect(p.llamadas.some((l) => l.url === "/api/sessions/sesion-guardada")).toBe(true)
  })

  test("el historial se carga aunque /api/health falle (red)", async () => {
    const p = await abrir((l) => (l.url === "/api/health" ? { red: true } : { json: sesion }), { almacen: { "oc-session": "sesion-guardada" } })
    await hasta(() => p.mensajes().length === 1)
    expect(p.doc.getElementById("modelo")?.textContent).toBe("sin conexión")
  })

  test("el historial se carga aunque /api/health responda algo que no es JSON", async () => {
    const p = await abrir((l) => (l.url === "/api/health" ? { status: 502, texto: "<html>" } : { json: sesion }), { almacen: { "oc-session": "sesion-guardada" } })
    await hasta(() => p.mensajes().length === 1)
  })

  test("sin sesión previa (404) no pinta nada ni deja el formulario bloqueado", async () => {
    const p = await abrir((l) => base(l) ?? { json: respuestaBot() })
    await tick(30)
    expect(p.mensajes()).toEqual([])
    expect(entradaDe(p).disabled).toBe(false)
  })
})
