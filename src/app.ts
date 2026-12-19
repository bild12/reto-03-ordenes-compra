// Aplicación HTTP del chat con dependencias inyectadas. No tiene efectos al importarse (no lee env, no abre
// archivos, no imprime): por eso se puede probar con app.fetch sin red. src/server.ts la compone con las
// dependencias reales. Rutas: POST /api/chat · GET /api/sessions/:id · GET /api/health · GET / (front).
import { timingSafeEqual } from "node:crypto"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { Hono } from "hono"
import { z } from "zod/v4"
import { ejecutarTurno, type Presupuesto } from "./agent/ciclo.ts"
import { ErrorAlmacenamiento, PATRON_SESION, type AlmacenSesiones } from "./agent/sesiones.ts"
import type { LimiteConcurrencia } from "./concurrencia.ts"
import type { ProveedorLLM } from "./llm/adapter.ts"

export type DependenciasApp = {
  directorio: string
  llm: ProveedorLLM | null
  /** Mensaje mostrado cuando `llm` es null (clave ausente o proveedor no soportado). */
  errorConfiguracion: string
  sesiones: AlmacenSesiones
  consumo: Presupuesto
  turnos: LimiteConcurrencia
  config: { proveedor: string; modelo: string; claveAcceso: string; maxIteraciones: number; maxTokensSesion: number }
}

const CuerpoChat = z.object({
  sessionId: z.string().regex(PATRON_SESION).optional(),
  message: z.string().trim().min(1, "el mensaje está vacío").max(4000, "el mensaje supera 4000 caracteres"),
  /** Confirmación estructurada desde el front: casos que el usuario confirmó con el botón. */
  confirmar: z.array(z.string().regex(/^[a-z0-9-]{1,64}$/)).max(20).optional(),
})

export function crearApp(deps: DependenciasApp): Hono {
  const { directorio, llm, errorConfiguracion, sesiones, consumo, turnos, config } = deps
  const app = new Hono()

  const claveValida = (recibida: string | undefined): boolean => {
    const a = Buffer.from(recibida ?? "")
    const b = Buffer.from(config.claveAcceso)
    return a.length === b.length && timingSafeEqual(a, b)
  }

  // Protección opcional del link público: si ACCESS_KEY está definida, se exige en /api/chat y /api/sessions.
  app.use("/api/*", async (c, next) => {
    if (!config.claveAcceso || c.req.path === "/api/health") return next()
    if (!claveValida(c.req.header("x-access-key"))) return c.json({ ok: false, error: "clave de acceso inválida" }, 401)
    return next()
  })

  app.onError((_error, c) => c.json({ ok: false, error: "error interno del servidor" }, 500))

  app.get("/api/health", (c) =>
    c.json({ ok: llm !== null, provider: config.proveedor, model: config.modelo, requiere_clave_acceso: Boolean(config.claveAcceso), ...(llm ? {} : { error: errorConfiguracion }) }),
  )

  app.post("/api/chat", async (c) => {
    const cuerpo = CuerpoChat.safeParse(await c.req.json().catch(() => null))
    if (!cuerpo.success) return c.json({ ok: false, error: cuerpo.error.issues.map((i) => i.message).join("; ") }, 400)
    if (!llm) return c.json({ ok: false, error: errorConfiguracion }, 503)
    if (consumo.alcanzado()) return c.json({ ok: false, error: "se alcanzó el tope diario de uso del modelo configurado para este servicio; intenta mañana" }, 429)
    const sessionId = cuerpo.data.sessionId ?? crypto.randomUUID()

    // El cupo global se reserva ANTES de cargar la sesión: una ráfaga con ids aleatorios no puede llenar la
    // memoria con sesiones de peticiones que igual se rechazan. Toda salida temprana lo devuelve.
    if (!turnos.entrar()) {
      c.header("Retry-After", "5")
      return c.json({ ok: false, error: "el servicio está atendiendo el máximo de turnos simultáneos; reintenta en unos segundos" }, 503)
    }
    let sesion
    try {
      sesion = await sesiones.obtener(sessionId)
    } catch (error) {
      turnos.salir()
      if (error instanceof ErrorAlmacenamiento) return c.json({ ok: false, error: error.message }, 503)
      throw error
    }
    // Entre esta comprobación y `ocupada = true` no hay await: verificar y reservar la sesión es atómico.
    if (sesion.ocupada) {
      turnos.salir()
      return c.json({ ok: false, error: "la sesión está procesando otro mensaje" }, 409)
    }
    sesion.ocupada = true
    try {
      const turno = await ejecutarTurno(sesion, cuerpo.data.message, llm, {
        directorio,
        maxIteraciones: config.maxIteraciones,
        maxTokensSesion: config.maxTokensSesion,
        // El tope diario se descuenta por cada llamada al modelo dentro del turno, no al final.
        presupuesto: consumo,
        // Si el cliente se desconecta, el turno se corta y libera la sesión en lugar de seguir gastando.
        senal: c.req.raw.signal,
      }, cuerpo.data.confirmar)
      return c.json({ ok: true, sessionId, ...turno })
    } catch {
      return c.json({ ok: true, sessionId, reply: "⚠️ Ocurrió un error interno procesando el turno. La sesión sigue activa.", toolCalls: [], needsConfirmation: false, pendientes: sesion.pendientes, confirmados: [] })
    } finally {
      // Se persiste ANTES de liberar: un turno nuevo de la misma sesión no puede empezar (ni guardar)
      // mientras la escritura del anterior sigue en curso.
      await sesiones.guardar(sesion).catch(() => undefined)
      sesion.ocupada = false
      turnos.salir()
    }
  })

  app.get("/api/sessions/:id", async (c) => {
    const id = c.req.param("id")
    if (!PATRON_SESION.test(id)) return c.json({ ok: false, error: "id de sesión inválido" }, 400)
    let sesion
    try {
      sesion = await sesiones.existe(id)
    } catch (error) {
      if (error instanceof ErrorAlmacenamiento) return c.json({ ok: false, error: error.message }, 503)
      throw error
    }
    if (!sesion) return c.json({ ok: false, error: "sesión no encontrada" }, 404)
    return c.json({ ok: true, sessionId: id, creada: sesion.creada, tokens: sesion.tokens, pendientes: sesion.pendientes, historial: sesion.historial })
  })

  app.get("/", async (c) => c.html(await readFile(join(directorio, "web", "index.html"), "utf8")))

  return app
}
