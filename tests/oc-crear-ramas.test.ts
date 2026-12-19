// oc_crear y herramientas relacionadas con un SapAdapter inyectado (configurarSap): ramas de rechazo, fallos
// parciales (SAP / auditoría), idempotencia con SAP lento, y fallo cerrado ante errores de lectura del paquete.
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test"
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { SapAdapter } from "../src/sap/adapter.ts"
import { SapMock } from "../src/sap/mock.ts"
import { configurarSap } from "../src/tools/oc.ts"
import { ejecutarHerramienta } from "../src/tools/registro.ts"
import { crearDirectorioPrueba, limpiarDirectorio } from "./ayuda.ts"

const directorio = await crearDirectorioPrueba()
const aislados: string[] = []

beforeEach(() => limpiarDirectorio(directorio))
afterEach(() => configurarSap((d) => new SapMock(d)))
afterAll(async () => {
  await limpiarDirectorio(directorio, true)
  await Promise.all(aislados.map((d) => rm(d, { recursive: true, force: true })))
})

const ctx = (extra: { sessionId?: string; confirmados?: string[] } = {}) => ({ directory: directorio, sessionId: extra.sessionId ?? "s-ramas", ...(extra.confirmados ? { confirmados: extra.confirmados } : {}) })
const datos = (salida: string): Record<string, unknown> => (JSON.parse(salida) as { data?: Record<string, unknown> }).data ?? {}
const error = (salida: string): string => String((JSON.parse(salida) as { error?: string }).error ?? "")
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

type Opciones = { latenciaMs?: number; proveedor?: "real" | "inactivo" | "inexistente"; fallosAlCrear?: number }
/** Envuelve SapMock con latencia, contadores de solape y fallos programables. */
function sapConEspia(dir: string, o: Opciones = {}) {
  const real = new SapMock(dir)
  const espia = { busquedas: 0, creaciones: 0, enVuelo: 0, maxEnVuelo: 0 }
  let fallos = o.fallosAlCrear ?? 0
  const medir = async <T>(f: () => Promise<T>): Promise<T> => {
    espia.enVuelo++
    espia.maxEnVuelo = Math.max(espia.maxEnVuelo, espia.enVuelo)
    try {
      await sleep(o.latenciaMs ?? 0)
      return await f()
    } finally {
      espia.enVuelo--
    }
  }
  const adaptador: SapAdapter = {
    consultarProveedor: async (nit) => {
      if (o.proveedor === "inactivo") return { codigo_sap: "0000", activo: false }
      if (o.proveedor === "inexistente") return null
      return real.consultarProveedor(nit)
    },
    buscarOrdenPorReferencia: (id) => medir(() => { espia.busquedas++; return real.buscarOrdenPorReferencia(id) }),
    crearOrden: (orden) => medir(async () => {
      espia.creaciones++
      if (fallos > 0) {
        fallos--
        throw new Error("SAP no disponible (503)")
      }
      return real.crearOrden(orden)
    }),
  }
  configurarSap(() => adaptador)
  return espia
}

async function filasControl(dir = directorio): Promise<string[][]> {
  const texto = await readFile(join(dir, "out", "control.csv"), "utf8").catch(() => "")
  return texto.split("\n").filter(Boolean).slice(1).map((l) => l.split(","))
}
const resultados = async (dir = directorio) => (await filasControl(dir)).map((f) => f[1])
const ordenesSap = async (dir = directorio): Promise<number> => (await readFile(join(dir, "out", "sap", "ordenes.jsonl"), "utf8").catch(() => "")).split("\n").filter(Boolean).length

/** Copia aislada y escribible de fixtures/ (los del repo nunca se modifican). */
async function aislado(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "reto03-ramas-"))
  aislados.push(dir)
  await cp("fixtures", join(dir, "fixtures"), { recursive: true })
  return dir
}

describe("rechazos de oc_crear", () => {
  test("proveedor inactivo en SAP al momento de crear → bloqueada, no se crea y queda auditada", async () => {
    const espia = sapConEspia(directorio, { proveedor: "inactivo" })
    const r = await ejecutarHerramienta("oc_crear", { caso: "sol-001" }, ctx())
    expect(r.ok).toBe(false)
    expect(error(r.salida)).toContain("no está activo en SAP")
    expect(espia.creaciones).toBe(0)
    expect(await ordenesSap()).toBe(0)
    expect(await resultados()).toEqual(["bloqueada"])
  })

  test("proveedor inexistente en SAP → bloqueada", async () => {
    const espia = sapConEspia(directorio, { proveedor: "inexistente" })
    const r = await ejecutarHerramienta("oc_crear", { caso: "sol-001" }, ctx())
    expect(r.ok).toBe(false)
    expect(espia.creaciones).toBe(0)
    expect(await resultados()).toEqual(["bloqueada"])
  })

  test("solicitud bloqueada por los controles (sol-002 RC1, sol-003 RC2/RC3): no se crea nunca, ni con confirmado", async () => {
    sapConEspia(directorio)
    for (const caso of ["sol-002", "sol-003"]) {
      const r = await ejecutarHerramienta("oc_crear", { caso, confirmado: true }, ctx({ confirmados: [caso] }))
      expect(r.ok).toBe(false)
      expect(error(r.salida)).toContain("bloqueado")
    }
    expect(await ordenesSap()).toBe(0)
    expect(await resultados()).toEqual(["bloqueada", "bloqueada"])
  })

  test("payload alterado (precio) → rechazada_integridad; payload con esquema inválido → rechazada_integridad; el original → creada", async () => {
    sapConEspia(directorio)
    const construido = datos((await ejecutarHerramienta("oc_construir_payload", { caso: "sol-001" }, ctx())).salida) as { orden: { posiciones: { precio_unitario: number }[] } }
    const alterado = structuredClone(construido.orden)
    if (alterado.posiciones[0]) alterado.posiciones[0].precio_unitario = 1
    const r1 = await ejecutarHerramienta("oc_crear", { caso: "sol-001", payload: alterado }, ctx())
    expect(r1.ok).toBe(false)
    expect(error(r1.salida)).toContain("no coincide con la fuente")
    const r2 = await ejecutarHerramienta("oc_crear", { caso: "sol-001", payload: { cualquier: "cosa" } }, ctx())
    expect(r2.ok).toBe(false)
    expect(error(r2.salida)).toContain("no coincide con la fuente")
    expect(await ordenesSap()).toBe(0)

    const r3 = await ejecutarHerramienta("oc_crear", { caso: "sol-001", payload: construido.orden }, ctx())
    expect(r3.ok).toBe(true)
    expect(await resultados()).toEqual(["rechazada_integridad", "rechazada_integridad", "creada"])
  })

  test("sin correo de aprobación → los controles lo bloquean, no se crea y el intento queda auditado", async () => {
    sapConEspia(directorio)
    const dir = await aislado()
    await rm(join(dir, "fixtures", "reto-03", "solicitudes", "sol-001", "aprobacion.json"))
    const r = await ejecutarHerramienta("oc_crear", { caso: "sol-001" }, { directory: dir, sessionId: "x" })
    expect(r.ok).toBe(false)
    expect(await resultados(dir)).toEqual(["bloqueada"])
    expect(await ordenesSap(dir)).toBe(0)
  })

  test("caso inexistente → error claro sin excepción", async () => {
    const r = await ejecutarHerramienta("oc_crear", { caso: "sol-999" }, ctx())
    expect(r.ok).toBe(false)
    expect(error(r.salida)).toContain("no existe")
  })
})

describe("fallos parciales", () => {
  test("SAP falla al crear: ok=false, fila 'error' en la auditoría y el reintento crea la OC una sola vez", async () => {
    const espia = sapConEspia(directorio, { fallosAlCrear: 1 })
    const primero = await ejecutarHerramienta("oc_crear", { caso: "sol-001" }, ctx())
    expect(primero.ok).toBe(false)
    expect(error(primero.salida)).toContain("SAP no disponible")
    expect(await ordenesSap()).toBe(0)

    const segundo = await ejecutarHerramienta("oc_crear", { caso: "sol-001" }, ctx())
    expect(segundo.ok).toBe(true)
    expect(datos(segundo.salida)["idempotente"]).toBe(false)
    expect(await ordenesSap()).toBe(1)
    expect(espia.creaciones).toBe(2)
    expect(await resultados()).toEqual(["error", "creada"])
  })

  test("falla la auditoría DESPUÉS de crear en SAP: la OC se devuelve con advertencia (no ok=false) y el reintento tampoco la esconde", async () => {
    sapConEspia(directorio)
    // control.csv como directorio: cualquier escritura de auditoría falla con EISDIR.
    await mkdir(join(directorio, "out", "control.csv"), { recursive: true })
    const r = await ejecutarHerramienta("oc_crear", { caso: "sol-001" }, ctx())
    expect(r.ok).toBe(true)
    const d = datos(r.salida)
    expect(d["numero_oc"]).toBe("4500000001")
    expect(String(d["advertencia_auditoria"])).toContain("4500000001")
    expect(await ordenesSap()).toBe(1)

    const reintento = await ejecutarHerramienta("oc_crear", { caso: "sol-001" }, ctx())
    expect(reintento.ok).toBe(true)
    expect(datos(reintento.salida)["numero_oc"]).toBe("4500000001")
    expect(datos(reintento.salida)["idempotente"]).toBe(true)
    expect(String(datos(reintento.salida)["advertencia_auditoria"])).toContain("auditoría")
    expect(await ordenesSap()).toBe(1)
  })

  test("si además falla la auditoría del error, el error original no se enmascara", async () => {
    sapConEspia(directorio, { fallosAlCrear: 1 })
    await mkdir(join(directorio, "out", "control.csv"), { recursive: true })
    const r = await ejecutarHerramienta("oc_crear", { caso: "sol-001" }, ctx())
    expect(r.ok).toBe(false)
    expect(error(r.salida)).toContain("SAP no disponible")
  })
})

describe("concurrencia con SAP lento", () => {
  test("6 sesiones crean la misma solicitud con un SAP de 25 ms: SAP recibe UNA creación y las demás son idempotentes", async () => {
    const espia = sapConEspia(directorio, { latenciaMs: 25 })
    const rs = await Promise.all(Array.from({ length: 6 }, (_, i) => ejecutarHerramienta("oc_crear", { caso: "sol-001" }, ctx({ sessionId: `s-lento-${i}` }))))
    expect(rs.every((r) => r.ok)).toBe(true)
    expect(rs.filter((r) => datos(r.salida)["idempotente"] === false)).toHaveLength(1)
    expect(new Set(rs.map((r) => datos(r.salida)["numero_oc"])).size).toBe(1)
    expect(espia.creaciones).toBe(1)
    expect(espia.maxEnVuelo).toBe(1) // buscar → crear de la misma solicitud nunca se solapan
    expect(await ordenesSap()).toBe(1)
    expect(await resultados()).toEqual(["creada", "idempotente", "idempotente", "idempotente", "idempotente", "idempotente"])
  })

  test("solicitudes DISTINTAS no se serializan entre sí (el candado es por solicitud, no global)", async () => {
    const espia = sapConEspia(directorio, { latenciaMs: 40 })
    const casos = ["sol-001", "sol-004", "sol-005", "sol-006"]
    const rs = await Promise.all(casos.map((caso) => ejecutarHerramienta("oc_crear", { caso, confirmado: true }, ctx({ sessionId: `s-${caso}`, confirmados: casos }))))
    expect(rs.every((r) => r.ok)).toBe(true)
    expect(espia.maxEnVuelo).toBeGreaterThan(1)
    expect(await ordenesSap()).toBe(4)
    const numeros = (await readFile(join(directorio, "out", "sap", "ordenes.jsonl"), "utf8")).split("\n").filter(Boolean).map((l) => (JSON.parse(l) as { numero_oc: string }).numero_oc)
    expect(new Set(numeros).size).toBe(4)
  })

  test("confirmación distinta por sesión sobre el mismo caso: solo crea quien la tiene y nunca se duplica", async () => {
    sapConEspia(directorio, { latenciaMs: 10 })
    const [conHost, sinHost] = await Promise.all([
      ejecutarHerramienta("oc_crear", { caso: "sol-004", confirmado: true }, ctx({ sessionId: "con-host", confirmados: ["sol-004"] })),
      ejecutarHerramienta("oc_crear", { caso: "sol-004", confirmado: true }, ctx({ sessionId: "sin-host", confirmados: [] })),
    ])
    expect(conHost.ok).toBe(true)
    expect(await ordenesSap()).toBe(1)
    // Quien no confirmó, o ve la OC ya creada (idempotente) o queda pendiente de confirmación; nunca crea otra.
    if (sinHost.ok) expect(datos(sinHost.salida)["idempotente"]).toBe(true)
    else expect(error(sinHost.salida)).toContain("requiere confirmación")
    const orden = JSON.parse((await readFile(join(directorio, "out", "sap", "ordenes.jsonl"), "utf8")).split("\n").filter(Boolean)[0] as string) as { orden: { excepciones: { confirmado_por: string }[] } }
    expect(orden.orden.excepciones[0]?.confirmado_por).toContain("con-host")
  })
})

describe("paquete enviado por el modelo vs. fuente", () => {
  test.each([
    ["valor_total", 1],
    ["cantidad", 999],
    ["valor_unitario", 1],
    ["centro_costo", "CC-9999"],
    ["subarea", "Otra"],
    ["solicitud_id", "SOL-X"],
  ])("oc_validar y oc_construir_payload rechazan un paquete con %s distinto de la fuente", async (campo, valor) => {
    for (const herramienta of ["oc_validar", "oc_construir_payload"]) {
      const r = await ejecutarHerramienta(herramienta, { caso: "sol-001", paquete: { solicitud: { [campo]: valor } } }, ctx())
      expect(r.ok).toBe(false)
      expect(error(r.salida)).toContain(`difiere de la fuente en "${campo}"`)
    }
  })

  test("un paquete que coincide con la fuente (o sin campos críticos) se acepta", async () => {
    const leido = datos((await ejecutarHerramienta("oc_leer_paquete", { caso: "sol-001" }, ctx())).salida)
    expect((await ejecutarHerramienta("oc_validar", { caso: "sol-001", paquete: leido }, ctx())).ok).toBe(true)
    expect((await ejecutarHerramienta("oc_validar", { caso: "sol-001", paquete: { solicitud: {} } }, ctx())).ok).toBe(true)
    expect((await ejecutarHerramienta("oc_validar", { caso: "sol-001", paquete: "no es un objeto" }, ctx())).ok).toBe(true)
  })
})

describe("fallo cerrado ante errores de lectura del paquete", () => {
  test("factura.txt ilegible (EISDIR) NO se toma por 'sin factura': no se omite RC8 ni se crea una OC retroactiva", async () => {
    sapConEspia(directorio)
    const dir = await aislado()
    const factura = join(dir, "fixtures", "reto-03", "solicitudes", "sol-005", "factura.txt")
    await rm(factura)
    await mkdir(factura) // mismo nombre, pero es un directorio: leerlo falla con EISDIR (no con ENOENT)

    const validar = await ejecutarHerramienta("oc_validar", { caso: "sol-005" }, { directory: dir, sessionId: "x" })
    expect(validar.ok).toBe(false)
    expect(error(validar.salida)).toContain("no se pudo leer factura.txt")

    // Con confirmado=true del host, antes se creaba sin RC8; ahora no se crea nada.
    const crear = await ejecutarHerramienta("oc_crear", { caso: "sol-005", confirmado: true }, { directory: dir, sessionId: "x", confirmados: ["sol-005"] })
    expect(crear.ok).toBe(false)
    expect(error(crear.salida)).toContain("no se pudo leer factura.txt")
    expect(await ordenesSap(dir)).toBe(0)
  })

  test("sin factura.txt (ENOENT) sigue siendo un caso normal", async () => {
    const r = await ejecutarHerramienta("oc_validar", { caso: "sol-001" }, ctx())
    expect(r.ok).toBe(true)
  })

  test("aprobacion.json y cotizacion.txt ilegibles también fallan cerrado, con el nombre del archivo", async () => {
    const dir = await aislado()
    for (const archivo of ["aprobacion.json", "cotizacion.txt"]) {
      const ruta = join(dir, "fixtures", "reto-03", "solicitudes", "sol-001", archivo)
      await rm(ruta)
      await mkdir(ruta)
      const r = await ejecutarHerramienta("oc_leer_paquete", { caso: "sol-001" }, { directory: dir, sessionId: "x" })
      expect(r.ok).toBe(false)
      expect(error(r.salida)).toContain(`no se pudo leer ${archivo}`)
      await rm(ruta, { recursive: true })
      await writeFile(ruta, "", "utf8")
    }
  })
})
