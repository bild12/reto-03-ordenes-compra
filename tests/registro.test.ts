// Registro de herramientas (src/tools/registro.ts) y bitácoras (src/dominio/bitacoras.ts):
// definiciones para el modelo, ejecución que nunca lanza, resumen por herramienta, log.jsonl y control.csv.
import { afterAll, beforeEach, describe, expect, test } from "bun:test"
import { cp, mkdir, mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import ExcelJS from "exceljs"
import { registrarControl, registrarLog, type FilaControl } from "../src/dominio/bitacoras.ts"
import { definiciones, ejecutarHerramienta, HERRAMIENTAS } from "../src/tools/registro.ts"
import { crearDirectorioPrueba, limpiarDirectorio } from "./ayuda.ts"

const directorio = await crearDirectorioPrueba()
const ctx = { directory: directorio, sessionId: "sesion-registro" }
const aisladoRaiz = await mkdtemp(join(tmpdir(), "reto03-registro-"))

beforeEach(() => limpiarDirectorio(directorio))
afterAll(async () => {
  await limpiarDirectorio(directorio, true)
  await rm(aisladoRaiz, { recursive: true, force: true })
})

const NOMBRES = ["oc_leer_paquete", "oc_validar", "oc_construir_payload", "oc_generar_evidencia", "oc_crear", "oc_leer_excel"]

async function lineasLog(dir = directorio): Promise<Record<string, unknown>[]> {
  const texto = await readFile(join(dir, "out", "log.jsonl"), "utf8")
  return texto.split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>)
}

async function lineasControl(dir = directorio): Promise<string[]> {
  return (await readFile(join(dir, "out", "control.csv"), "utf8")).split("\n").filter(Boolean)
}

describe("definiciones()", () => {
  test("lista exactamente las 6 herramientas del módulo oc_*", () => {
    expect(definiciones().map((d) => d.nombre).sort()).toEqual([...NOMBRES].sort())
    expect(Object.keys(HERRAMIENTAS).sort()).toEqual([...NOMBRES].sort())
  })

  test("cada definición tiene descripción y un esquema JSON de objeto, sin $schema", () => {
    for (const d of definiciones()) {
      expect(d.descripcion.length).toBeGreaterThan(20)
      expect(d.esquema["type"]).toBe("object")
      expect(typeof d.esquema["properties"]).toBe("object")
      expect(d.esquema["properties"]).not.toBeNull()
      expect("$schema" in d.esquema).toBe(false)
      // Debe poder viajar tal cual al proveedor del LLM.
      expect(JSON.parse(JSON.stringify(d.esquema))).toEqual(d.esquema)
    }
  })

  test("las herramientas por caso exigen 'caso' y oc_leer_excel exige 'ruta'", () => {
    const porNombre = Object.fromEntries(definiciones().map((d) => [d.nombre, d.esquema]))
    for (const nombre of NOMBRES.filter((n) => n !== "oc_leer_excel")) {
      expect(porNombre[nombre]?.["required"]).toEqual(["caso"])
      const props = porNombre[nombre]?.["properties"] as Record<string, { type?: string; pattern?: string }>
      expect(props["caso"]?.type).toBe("string")
      expect(props["caso"]?.pattern).toBeString()
    }
    expect(porNombre["oc_leer_excel"]?.["required"]).toEqual(["ruta"])
  })

  test("oc_crear expone 'payload' y 'confirmado' como opcionales", () => {
    const esquema = definiciones().find((d) => d.nombre === "oc_crear")?.esquema as { properties: Record<string, { type?: string }>; required: string[] }
    expect(Object.keys(esquema.properties).sort()).toEqual(["caso", "confirmado", "payload"])
    expect(esquema.properties["confirmado"]?.type).toBe("boolean")
    expect(esquema.required).toEqual(["caso"])
  })
})

describe("ejecutarHerramienta · errores", () => {
  test("herramienta desconocida → ok:false 'herramienta desconocida', sin lanzar", async () => {
    const r = await ejecutarHerramienta("oc_inexistente", { caso: "sol-001" }, ctx)
    expect(r.ok).toBe(false)
    expect(r.nombre).toBe("oc_inexistente")
    expect(r.resumen).toBe("error: herramienta desconocida: oc_inexistente")
    expect(JSON.parse(r.salida)).toEqual({ ok: false, error: "herramienta desconocida: oc_inexistente" })
  })

  test("un nombre con mayúsculas, vacío o con prefijo distinto tampoco existe", async () => {
    for (const nombre of ["", "OC_VALIDAR", "validar", "oc_validar ", "oc.validar"]) {
      const r = await ejecutarHerramienta(nombre, { caso: "sol-001" }, ctx)
      expect(r.ok).toBe(false)
      expect(r.resumen).toBe(`error: herramienta desconocida: ${nombre}`)
    }
  })

  // Regresión: HERRAMIENTAS[nombre] resolvía propiedades heredadas de Object.prototype y ejecutarHerramienta lanzaba
  // TypeError ("herramienta.execute is not a function") con nombres que elige el modelo, rompiendo "nunca lanza".
  test.each(["constructor", "toString", "valueOf", "hasOwnProperty", "__proto__", "isPrototypeOf"])("el nombre heredado '%s' devuelve 'herramienta desconocida' sin lanzar", async (nombre) => {
    const r = await ejecutarHerramienta(nombre, {}, ctx)
    expect(r.ok).toBe(false)
    expect(r.resumen).toBe(`error: herramienta desconocida: ${nombre}`)
  })

  test("argumentos inválidos → 'argumentos inválidos' con el campo y sin ejecutar la herramienta", async () => {
    for (const args of [{}, { caso: 123 }, { caso: "../etc" }, { caso: "SOL-001" }, { caso: "" }]) {
      const r = await ejecutarHerramienta("oc_validar", args, ctx)
      expect(r.ok).toBe(false)
      expect(r.resumen).toContain("argumentos inválidos")
      expect(r.resumen).toContain("caso")
    }
    // Nada se escribió salvo el log: la herramienta no llegó a ejecutarse.
    await expect(readFile(join(directorio, "out", "control.csv"), "utf8")).rejects.toThrow()
  })

  test("un tipo incorrecto en 'confirmado' se rechaza antes de crear nada", async () => {
    const r = await ejecutarHerramienta("oc_crear", { caso: "sol-001", confirmado: "si" }, ctx)
    expect(r.ok).toBe(false)
    expect(r.resumen).toContain("argumentos inválidos")
    expect(r.resumen).toContain("confirmado")
    await expect(readFile(join(directorio, "out", "control.csv"), "utf8")).rejects.toThrow()
  })

  test("un caso inexistente devuelve un error legible con ok:false", async () => {
    const r = await ejecutarHerramienta("oc_leer_paquete", { caso: "sol-999" }, ctx)
    expect(r.ok).toBe(false)
    expect(r.resumen).toBe('error: el caso "sol-999" no existe')
  })

  test("el resultado conserva los argumentos originales y 'salida' siempre es JSON parseable", async () => {
    const r = await ejecutarHerramienta("oc_validar", { caso: "sol-001" }, ctx)
    expect(r.argumentos).toEqual({ caso: "sol-001" })
    expect(JSON.parse(r.salida)).toMatchObject({ ok: true })
  })
})

describe("ejecutarHerramienta · bitácora out/log.jsonl", () => {
  test("agrega una línea JSON por llamada con ts, sessionId, herramienta, ok y resumen", async () => {
    await ejecutarHerramienta("oc_leer_paquete", { caso: "sol-001" }, ctx)
    await ejecutarHerramienta("oc_validar", { caso: "sol-002" }, ctx)
    await ejecutarHerramienta("oc_inexistente", {}, { ...ctx, sessionId: "otra-sesion" })
    const lineas = await lineasLog()
    expect(lineas).toHaveLength(3)
    expect(lineas.map((l) => [l["sessionId"], l["herramienta"], l["ok"]])).toEqual([
      ["sesion-registro", "oc_leer_paquete", true],
      ["sesion-registro", "oc_validar", true],
      ["otra-sesion", "oc_inexistente", false],
    ])
    for (const l of lineas) {
      expect(new Date(String(l["ts"])).toISOString()).toBe(String(l["ts"]))
      expect(l["resumen"]).toBeString()
    }
    expect(lineas[0]?.["argumentos"]).toEqual({ caso: "sol-001" })
    expect(lineas[2]?.["resumen"]).toBe("error: herramienta desconocida: oc_inexistente")
  })

  test("los argumentos escalares se registran tal cual y los objetos se resumen por tamaño (no su contenido)", async () => {
    const paquete = { solicitud: { solicitud_id: "SOL-2026-001", valor_total: 11400000 }, secreto: "NO-DEBE-APARECER-EN-EL-LOG" }
    await ejecutarHerramienta("oc_validar", { caso: "sol-001", paquete }, ctx)
    await ejecutarHerramienta("oc_crear", { caso: "sol-001", confirmado: true, payload: { x: [1, 2, 3] } }, ctx)
    const [validar, crear] = await lineasLog()
    expect(validar?.["argumentos"]).toEqual({ caso: "sol-001", paquete: `<paquete: ${JSON.stringify(paquete).length} caracteres>` })
    expect(crear?.["argumentos"]).toEqual({ caso: "sol-001", confirmado: true, payload: `<payload: ${JSON.stringify({ x: [1, 2, 3] }).length} caracteres>` })
    expect(await readFile(join(directorio, "out", "log.jsonl"), "utf8")).not.toContain("NO-DEBE-APARECER-EN-EL-LOG")
  })

  test("los argumentos inválidos también quedan registrados (con ok:false)", async () => {
    await ejecutarHerramienta("oc_validar", { caso: 123 }, ctx)
    const [linea] = await lineasLog()
    expect(linea?.["ok"]).toBe(false)
    expect(linea?.["argumentos"]).toEqual({ caso: 123 })
    expect(String(linea?.["resumen"])).toContain("argumentos inválidos")
  })

  test("el resumen del log se trunca a 300 caracteres pero el resultado devuelto no", async () => {
    const r = await ejecutarHerramienta("oc_crear", { caso: "sol-003" }, ctx)
    expect(r.ok).toBe(false)
    expect(r.resumen.length).toBeGreaterThan(300)
    const [linea] = await lineasLog()
    expect(String(linea?.["resumen"])).toHaveLength(300)
    expect(r.resumen.startsWith(String(linea?.["resumen"]))).toBe(true)
  })

  test("si no se puede escribir el log, la herramienta igual devuelve su resultado (el fallo de bitácora se ignora)", async () => {
    // Un archivo ocupa el lugar de out/: mkdir y appendFile fallan, pero la llamada no debe lanzar.
    const dir = await mkdtemp(join(aisladoRaiz, "sin-log-"))
    await cp("fixtures", join(dir, "fixtures"), { recursive: true })
    await Bun.write(join(dir, "out"), "soy un archivo, no una carpeta")
    const r = await ejecutarHerramienta("oc_leer_paquete", { caso: "sol-001" }, { directory: dir, sessionId: "x" })
    expect(r.ok).toBe(true)
  })

  test("registrarLog crea out/ si no existe y llamadas simultáneas dejan una línea íntegra cada una", async () => {
    const dir = await mkdtemp(join(aisladoRaiz, "log-"))
    await Promise.all(Array.from({ length: 20 }, (_, i) => registrarLog(dir, { sessionId: `s${i}`, herramienta: "oc_validar", argumentos: { i }, ok: true, resumen: "ok" })))
    const lineas = await lineasLog(dir)
    expect(lineas).toHaveLength(20)
    expect(new Set(lineas.map((l) => l["sessionId"])).size).toBe(20)
  })
})

describe("resumen por herramienta", () => {
  test("oc_validar: apta sin hallazgos", async () => {
    const r = await ejecutarHerramienta("oc_validar", { caso: "sol-001" }, ctx)
    expect(r.resumen).toBe("apta=true · bloqueos: ninguna · confirmaciones: ninguna · retroactiva=false")
  })

  test("oc_validar: lista los códigos de bloqueo (RC1) y de confirmación (RC8 + retroactiva)", async () => {
    expect((await ejecutarHerramienta("oc_validar", { caso: "sol-002" }, ctx)).resumen).toBe("apta=false · bloqueos: RC1 · confirmaciones: ninguna · retroactiva=false")
    expect((await ejecutarHerramienta("oc_validar", { caso: "sol-003" }, ctx)).resumen).toBe("apta=false · bloqueos: RC2, RC3 · confirmaciones: ninguna · retroactiva=false")
    expect((await ejecutarHerramienta("oc_validar", { caso: "sol-005" }, ctx)).resumen).toBe("apta=true · bloqueos: ninguna · confirmaciones: RC8 · retroactiva=true")
  })

  test("oc_leer_paquete: id · proveedor · total, sin 'faltan' cuando el paquete está completo", async () => {
    const r = await ejecutarHerramienta("oc_leer_paquete", { caso: "sol-001" }, ctx)
    expect(r.ok).toBe(true)
    expect(r.resumen).toBe("SOL-2026-001 · TecnoSuministros S.A.S. · total 11400000")
  })

  test("oc_leer_paquete: con documentos faltantes los lista en el resumen", async () => {
    const dir = await mkdtemp(join(aisladoRaiz, "faltantes-"))
    await cp("fixtures", join(dir, "fixtures"), { recursive: true })
    const carpeta = join(dir, "fixtures", "reto-03", "solicitudes", "sol-001")
    await rm(join(carpeta, "aprobacion.json"))
    await rm(join(carpeta, "cotizacion.txt"))
    const r = await ejecutarHerramienta("oc_leer_paquete", { caso: "sol-001" }, { directory: dir, sessionId: "x" })
    expect(r.ok).toBe(true)
    expect(r.resumen).toBe("SOL-2026-001 · TecnoSuministros S.A.S. · total 11400000 · faltan: cotizacion, aprobacion")
  })

  test("oc_generar_evidencia sin correo de aprobación → error legible y no escribe archivos", async () => {
    const dir = await mkdtemp(join(aisladoRaiz, "sin-aprobacion-"))
    await cp("fixtures", join(dir, "fixtures"), { recursive: true })
    await rm(join(dir, "fixtures", "reto-03", "solicitudes", "sol-001", "aprobacion.json"))
    const r = await ejecutarHerramienta("oc_generar_evidencia", { caso: "sol-001" }, { directory: dir, sessionId: "x" })
    expect(r.ok).toBe(false)
    expect(r.resumen).toBe("error: no hay correo de aprobación: pídalo al solicitante")
    await expect(readFile(join(dir, "out", "sol-001", "aprobacion.txt"), "utf8")).rejects.toThrow()
  })

  test("oc_construir_payload: éxito con la ruta de trazabilidad y bloqueo cuando hay bloqueos", async () => {
    const ok = await ejecutarHerramienta("oc_construir_payload", { caso: "sol-001" }, ctx)
    expect(ok.ok).toBe(true)
    expect(ok.resumen).toMatch(/^payload válido · trazabilidad en out[\\/]sol-001[\\/]trazabilidad\.json$/)
    expect((JSON.parse(ok.salida) as { data: { montos_legibles: { moneda: string } } }).data.montos_legibles.moneda).toBeString()

    const bloqueado = await ejecutarHerramienta("oc_construir_payload", { caso: "sol-002" }, ctx)
    expect(bloqueado.ok).toBe(false)
    expect(bloqueado.resumen).toBe("error: no se construye el payload: hay bloqueos (RC1)")
  })

  test("oc_generar_evidencia: ruta del .txt y los primeros 12 caracteres del sha256 con '…'", async () => {
    const r = await ejecutarHerramienta("oc_generar_evidencia", { caso: "sol-001" }, ctx)
    expect(r.ok).toBe(true)
    const data = (JSON.parse(r.salida) as { data: { ruta: string; ruta_pdf: string; sha256: string } }).data
    expect(data.sha256).toMatch(/^[0-9a-f]{64}$/)
    expect(r.resumen).toBe(`${data.ruta} · sha256 ${data.sha256.slice(0, 12)}…`)
    expect(data.ruta).toMatch(/^out[\\/]sol-001[\\/]aprobacion\.txt$/)
    expect(data.ruta_pdf).toMatch(/^out[\\/]sol-001[\\/]aprobacion\.pdf$/)
    expect(await readFile(join(directorio, data.ruta), "utf8")).toContain(`sha256: ${data.sha256}`)
  })

  test("oc_leer_excel: hoja y cantidad de filas (omitiendo las vacías)", async () => {
    const libro = new ExcelJS.Workbook()
    const hoja = libro.addWorksheet("Pedido")
    hoja.addRow(["item", "cantidad"])
    hoja.addRow(["Silla", 4])
    hoja.addRow([null, null])
    hoja.addRow(["Mesa", 2])
    await mkdir(join(directorio, "out"), { recursive: true })
    await libro.xlsx.writeFile(join(directorio, "out", "pedido.xlsx"))
    const r = await ejecutarHerramienta("oc_leer_excel", { ruta: "out/pedido.xlsx" }, ctx)
    expect(r.ok).toBe(true)
    expect(r.resumen).toBe('hoja "Pedido" · 2 filas')
  })

  test("oc_crear: creada, luego idempotente con el mismo número de OC", async () => {
    const primera = await ejecutarHerramienta("oc_crear", { caso: "sol-001" }, ctx)
    expect(primera.ok).toBe(true)
    const numero = /^OC (\d+) creada$/.exec(primera.resumen)?.[1]
    expect(numero).toBeString()

    const segunda = await ejecutarHerramienta("oc_crear", { caso: "sol-001" }, ctx)
    expect(segunda.ok).toBe(true)
    expect(segunda.resumen).toBe(`OC ${numero} ya existía (idempotente)`)
    expect(JSON.parse(segunda.salida)).toMatchObject({ ok: true, data: { numero_oc: numero, idempotente: true } })
  })

  test("oc_crear: bloqueada devuelve el motivo y no crea la OC", async () => {
    const r = await ejecutarHerramienta("oc_crear", { caso: "sol-002" }, ctx)
    expect(r.ok).toBe(false)
    expect(r.resumen).toContain("error: bloqueado, no se crea la OC. RC1:")
  })

  test("oc_crear con confirmaciones pendientes exige confirmación del host; con ella se crea", async () => {
    const sin = await ejecutarHerramienta("oc_crear", { caso: "sol-004" }, ctx)
    expect(sin.ok).toBe(false)
    expect(sin.resumen).toContain("requiere confirmación explícita")
    const con = await ejecutarHerramienta("oc_crear", { caso: "sol-004", confirmado: true }, { ...ctx, confirmados: ["sol-004"] })
    expect(con.ok).toBe(true)
    expect(con.resumen).toMatch(/^OC \d+ creada$/)
  })

  test("oc_crear escribe una fila de control por intento: pendiente, creada e idempotente", async () => {
    await ejecutarHerramienta("oc_crear", { caso: "sol-004" }, ctx)
    const confirmado = { ...ctx, confirmados: ["sol-004"] }
    await ejecutarHerramienta("oc_crear", { caso: "sol-004", confirmado: true }, confirmado)
    await ejecutarHerramienta("oc_crear", { caso: "sol-004", confirmado: true }, confirmado)
    const filas = (await lineasControl()).slice(1).map((l) => l.split(","))
    expect(filas.map((f) => [f[0], f[1]])).toEqual([
      ["SOL-2026-004", "pendiente_confirmacion"],
      ["SOL-2026-004", "creada"],
      ["SOL-2026-004", "idempotente"],
    ])
    expect(filas[0]?.[2]).toBe("")
    expect(filas[1]?.[2]).toMatch(/^\d+$/)
    expect(filas[2]?.[2]).toBe(filas[1]?.[2] as string)
  })
})

describe("registrarControl · out/control.csv", () => {
  const ENCABEZADO = "solicitud_id,resultado,numero_oc,retroactiva,bloqueos,confirmaciones,ts"
  const fila = (cambios: Partial<FilaControl> = {}): FilaControl => ({
    solicitud_id: "SOL-2026-001",
    resultado: "creada",
    numero_oc: "4500000001",
    retroactiva: false,
    bloqueos: [],
    confirmaciones: [],
    ...cambios,
  })
  const nuevoDir = (): Promise<string> => mkdtemp(join(aisladoRaiz, "control-"))

  test("crea out/ y el encabezado una sola vez, y agrega una fila por llamada", async () => {
    const dir = await nuevoDir()
    await registrarControl(dir, fila())
    await registrarControl(dir, fila({ resultado: "idempotente" }))
    await registrarControl(dir, fila({ resultado: "bloqueada", numero_oc: "", bloqueos: ["RC1"] }))
    const lineas = await lineasControl(dir)
    expect(lineas).toHaveLength(4)
    expect(lineas[0]).toBe(ENCABEZADO)
    expect(lineas.filter((l) => l === ENCABEZADO)).toHaveLength(1)
    expect(lineas.slice(1).map((l) => l.split(",")[1])).toEqual(["creada", "idempotente", "bloqueada"])
  })

  test("cada fila trae 7 columnas, retroactiva como true/false y un ts ISO válido", async () => {
    const dir = await nuevoDir()
    await registrarControl(dir, fila({ retroactiva: true, confirmaciones: ["RC8"] }))
    const columnas = (await lineasControl(dir))[1]?.split(",") as string[]
    expect(columnas).toHaveLength(7)
    expect(columnas.slice(0, 6)).toEqual(["SOL-2026-001", "creada", "4500000001", "true", "", "RC8"])
    expect(new Date(columnas[6] as string).toISOString()).toBe(columnas[6] as string)
  })

  test("varios bloqueos/confirmaciones se unen con ';' y la celda se entrecomilla", async () => {
    const dir = await nuevoDir()
    await registrarControl(dir, fila({ resultado: "bloqueada", bloqueos: ["RC2", "RC3"], confirmaciones: ["RC5", "RC6"] }))
    const linea = (await lineasControl(dir))[1] as string
    expect(linea).toContain(',"RC2;RC3","RC5;RC6",')
  })

  test("escapa comas, comillas y saltos de línea (RFC 4180) para no romper las columnas", async () => {
    const dir = await nuevoDir()
    await registrarControl(dir, fila({ solicitud_id: 'SOL,"1"', numero_oc: "a\nb", resultado: "error" }))
    const texto = await readFile(join(dir, "out", "control.csv"), "utf8")
    expect(texto).toContain('"SOL,""1""",error,"a\nb",false,,,')
  })

  test("un valor sin caracteres especiales no se entrecomilla", async () => {
    const dir = await nuevoDir()
    await registrarControl(dir, fila({ solicitud_id: "SOL-2026-001" }))
    expect((await lineasControl(dir))[1]?.startsWith("SOL-2026-001,creada,4500000001,false,,,")).toBe(true)
  })

  test("primeros registros simultáneos no duplican el encabezado ni dejan una fila antes de él", async () => {
    const dir = await nuevoDir()
    await Promise.all(Array.from({ length: 25 }, (_, i) => registrarControl(dir, fila({ solicitud_id: `SOL-${i}` }))))
    const lineas = await lineasControl(dir)
    expect(lineas).toHaveLength(26)
    expect(lineas[0]).toBe(ENCABEZADO)
    expect(lineas.filter((l) => l.startsWith("solicitud_id,"))).toHaveLength(1)
    expect(new Set(lineas.slice(1).map((l) => l.split(",")[0])).size).toBe(25)
  })

  test("registros de directorios distintos no se mezclan", async () => {
    const [a, b] = [await nuevoDir(), await nuevoDir()]
    await Promise.all([registrarControl(a, fila({ solicitud_id: "A" })), registrarControl(b, fila({ solicitud_id: "B" }))])
    expect((await lineasControl(a))[1]?.startsWith("A,")).toBe(true)
    expect((await lineasControl(b))[1]?.startsWith("B,")).toBe(true)
  })

  // Regresión: un '\r' suelto partía la fila para lectores que lo tratan como fin de línea.
  test("un valor con '\\r' se entrecomilla para no partir la fila", async () => {
    const dir = await nuevoDir()
    await registrarControl(dir, fila({ solicitud_id: "A\rB" }))
    const crudo = await readFile(join(dir, "out", "control.csv"), "utf8")
    expect(crudo).toContain('"A\rB",')
  })

  test.todo("control.csv debería neutralizar fórmulas (un solicitud_id que empiece por = + - @ se escribe tal cual y Excel lo ejecuta)")
})
