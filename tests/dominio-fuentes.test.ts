// Lectura y normalización de fuentes (src/dominio/fuentes.ts): parseo de cotización y factura,
// normalización de la aprobación y rutas de error de cargarPaquete. Los casos alterados se arman en
// un directorio temporal con una copia de fixtures/: los fixtures del repositorio no se tocan.
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  cargarMaestros,
  cargarPaquete,
  leerAprobacionCruda,
  montoMencionado,
  normalizarAprobacion,
  parsearCotizacion,
  parsearFactura,
  rutaCaso,
  type AprobacionCruda,
  type Cotizacion,
  type Factura,
} from "../src/dominio/fuentes.ts"

// ---------------------------------------------------------------------------------------------
// Documentos de texto
// ---------------------------------------------------------------------------------------------
function cotizacionOk(texto: string): Cotizacion {
  const r = parsearCotizacion(texto)
  if ("error" in r) throw new Error(r.error)
  return r
}
function facturaOk(texto: string): Factura {
  const r = parsearFactura(texto)
  if ("error" in r) throw new Error(r.error)
  return r
}

const COTIZACION = [
  "COTIZACIÓN CA-2026-0310",
  "Fecha: 2026-08-25",
  "Proveedor: Cloud Andina S.A.S.",
  "NIT: 901.222.333-1",
  "Cliente: Periferia IT Group S.A.S. - NIT 900.123.456-7",
  "",
  "TOTAL (IVA incluido): COP 26.500.000",
  "",
  "Validez de la oferta: 20 días",
].join("\n")

describe("parsearCotizacion", () => {
  test("extrae referencia, proveedor, NIT sin DV, total, moneda, fecha y validez", () => {
    expect(cotizacionOk(COTIZACION)).toEqual({
      referencia: "CA-2026-0310",
      proveedor: "Cloud Andina S.A.S.",
      nit: "901222333",
      total: 26_500_000,
      moneda: "COP",
      fecha: "2026-08-25",
      validez_hasta: "2026-09-14",
      texto: COTIZACION,
    })
  })

  test("lee el fixture completo de sol-001 (total, NIT y vigencia)", async () => {
    const texto = await readFile(join(rutaCaso(process.cwd(), "sol-001"), "cotizacion.txt"), "utf8")
    expect(cotizacionOk(texto)).toMatchObject({ referencia: "COT-TS-2026-0451", nit: "900555111", total: 11_400_000, moneda: "COP", fecha: "2026-08-18", validez_hasta: "2026-09-17" })
  })

  test("moneda USD con decimales de coma", () => {
    const c = cotizacionOk("COTIZACIÓN X-1\nFecha: 2026-01-10\nTOTAL: USD 1.500,50\nValidez de la oferta: 5 dias")
    expect(c).toMatchObject({ total: 1500.5, moneda: "USD", validez_hasta: "2026-01-15" })
  })

  test("la moneda se devuelve en mayúsculas aunque venga en minúsculas", () => {
    expect(cotizacionOk("TOTAL: cop 1.000").moneda).toBe("COP")
  })

  test.each([
    ["sin línea TOTAL", "COTIZACIÓN X\nFecha: 2026-08-25"],
    ["TOTAL sin moneda", "TOTAL: 1.000"],
    ["TOTAL no numérico", "TOTAL: COP mil pesos"],
    ["texto vacío", ""],
    ["TOTAL con formato anglosajón", "TOTAL: COP 1,000,000"],
  ])("%s → error de total ilegible", (_titulo, texto) => {
    expect(parsearCotizacion(texto)).toEqual({ error: "la cotización no tiene un TOTAL legible" })
  })

  test("los campos opcionales ausentes quedan en null o vacío", () => {
    const c = cotizacionOk("TOTAL: COP 5.000")
    expect(c).toMatchObject({ referencia: null, proveedor: "", nit: null, fecha: null, validez_hasta: null })
  })

  test("sin fecha o con fecha inválida no se calcula la validez, aunque haya días", () => {
    expect(cotizacionOk("TOTAL: COP 5.000\nValidez de la oferta: 30 días").validez_hasta).toBeNull()
    expect(cotizacionOk("Fecha: 2026-13-45\nTOTAL: COP 5.000\nValidez de la oferta: 30 días")).toMatchObject({ fecha: null, validez_hasta: null })
  })

  test("sin días de validez no hay fecha de vencimiento", () => {
    expect(cotizacionOk("Fecha: 2026-08-25\nTOTAL: COP 5.000\nValidez de la oferta: según acuerdo").validez_hasta).toBeNull()
  })

  test.each([
    ["0 días: vence el mismo día", 0, "2026-08-25"],
    ["1 día", 1, "2026-08-26"],
    ["cruza de mes", 10, "2026-09-04"],
    ["cruza de año", 150, "2027-01-22"],
  ])("validez %s", (_titulo, dias, esperado) => {
    expect(cotizacionOk(`Fecha: 2026-08-25\nTOTAL: COP 5.000\nValidez de la oferta: ${dias} días`).validez_hasta).toBe(esperado)
  })

  test("la referencia y el proveedor se leen aunque el encabezado use 'COTIZACION' sin tilde", () => {
    const c = cotizacionOk("COTIZACION ABC-9\nProveedor: Papelería Central Ltda.\nTOTAL: COP 3.200.000")
    expect(c.referencia).toBe("ABC-9")
    expect(c.proveedor).toBe("Papelería Central Ltda.")
  })

  test("las 6 cotizaciones de fixtures se parsean sin error", async () => {
    for (const caso of ["sol-001", "sol-002", "sol-003", "sol-004", "sol-005", "sol-006"]) {
      const texto = await readFile(join(rutaCaso(process.cwd(), caso), "cotizacion.txt"), "utf8")
      const r = parsearCotizacion(texto)
      expect("error" in r).toBe(false)
    }
  })

  test.todo("parsearCotizacion toma la primera línea que contiene 'total' ('Subtotal: …' del ítem) en vez de la línea 'TOTAL (IVA incluido)': con subtotal 100.000 y TOTAL 119.000 devuelve 100.000")
})

describe("parsearFactura", () => {
  const FACTURA = [
    "FACTURA ELECTRÓNICA DE VENTA No. FC-88231",
    "Fecha de emisión: 2026-08-10",
    "Vendedor: Papelería Central Ltda. - NIT 800.444.555-3",
    "Base gravable: COP 2.689.076",
    "IVA 19%: COP 510.924",
    "TOTAL: COP 3.200.000",
  ].join("\n")

  test("extrae número, fecha y total", () => {
    expect(facturaOk(FACTURA)).toEqual({ numero: "FC-88231", fecha: "2026-08-10", total: 3_200_000 })
  })

  test("lee el fixture de sol-005", async () => {
    const texto = await readFile(join(rutaCaso(process.cwd(), "sol-005"), "factura.txt"), "utf8")
    expect(facturaOk(texto)).toEqual({ numero: "FC-88231", fecha: "2026-08-10", total: 3_200_000 })
  })

  test("número sin punto ('No FC-1'), emisión sin tilde y fecha con hora", () => {
    expect(facturaOk("FACTURA DE VENTA No FC-1\nFecha de emision: 2026-08-10T10:00:00-05:00\nTOTAL: COP 1.000")).toEqual({ numero: "FC-1", fecha: "2026-08-10", total: 1000 })
  })

  test.each([
    ["sin número", "FACTURA DE VENTA\nFecha de emisión: 2026-08-10\nTOTAL: COP 1.000"],
    ["sin fecha", "FACTURA No. F-1\nTOTAL: COP 1.000"],
    ["fecha inválida", "FACTURA No. F-1\nFecha de emisión: 2026-13-45\nTOTAL: COP 1.000"],
    ["sin total", "FACTURA No. F-1\nFecha de emisión: 2026-08-10"],
    ["total sin moneda", "FACTURA No. F-1\nFecha de emisión: 2026-08-10\nTOTAL: 1.000"],
    ["total no numérico", "FACTURA No. F-1\nFecha de emisión: 2026-08-10\nTOTAL: COP n/d"],
    ["'TOTAL' que no está al inicio de la línea", "FACTURA No. F-1\nFecha de emisión: 2026-08-10\nSUBTOTAL: COP 1.000"],
    ["texto vacío", ""],
  ])("%s → error de factura ilegible", (_titulo, texto) => {
    expect(parsearFactura(texto)).toEqual({ error: "la factura no tiene número, fecha o total legibles" })
  })

  test.todo("parsearFactura toma el último 'No.' de la línea de encabezado: 'FACTURA No. FC-1 (anula No. FC-0)' devuelve número 'FC-0)'")
})

describe("montoMencionado", () => {
  test.each([
    ["Aprobado por 25 millones según la solicitud.", 25_000_000],
    ["Aprobado por 1,5 millones", 1_500_000],
    ["Aprobado por 12.5 millones", 12_500_000],
    ["APROBADO POR 30 MILLONES", 30_000_000],
    ["Aprobado hasta $25.000.000 en total", 25_000_000],
    ["Aprobado hasta $ 5.000.000", 5_000_000],
    ["Son 2 millones o $9.000.000: vale el de millones", 2_000_000],
  ])("%j → %p", (texto, esperado) => {
    expect(montoMencionado(texto)).toBe(esperado)
  })

  test.each([["Aprobado."], [""], ["Aprobado, son 3 puestos"], ["Aprobado $500"], ["Aprobado, millones de gracias"]])("%j → null", (texto) => {
    expect(montoMencionado(texto)).toBeNull()
  })

  test.todo("montoMencionado no detecta '$ 25,000,000' (separador de miles con coma) y lee '1.500 millones' como 1,5 millones en vez de 1.500 millones")
})

describe("normalizarAprobacion", () => {
  const cruda = (cuerpo: string): AprobacionCruda => ({
    de: "mlopez@periferia-ficticia.com",
    para: "juan@periferia-ficticia.com",
    fecha: "2026-08-21T10:02:00-05:00",
    asunto: "RE: Solicitud",
    cuerpo,
  })

  test.each([
    ["Aprobado, proceder con la orden de compra.", true],
    ["aprobado", true],
    ["APROBADA", true],
    ["Aprobada. Gracias", true],
    ["Hola, todo bien. Aprobado.", true],
    ["No aprobado", false],
    ["NO  APROBADA", false],
    ["no\taprobado", false],
    ["Aprobado en la reunión, pero no aprobado por finanzas", false],
    ["Desaprobado", false],
    ["Reprobado", false],
    ["Pendiente de aprobación", false],
    ["Rechazada", false],
    ["", false],
  ])("cuerpo %j → aprobado = %p", (cuerpo, aprobado) => {
    expect(normalizarAprobacion(cruda(cuerpo)).aprobado).toBe(aprobado)
  })

  test("conserva remitente, fecha y texto, y extrae el monto aprobado", () => {
    const n = normalizarAprobacion(cruda("Aprobado por 25 millones según la solicitud."))
    expect(n).toEqual({
      de: "mlopez@periferia-ficticia.com",
      fecha: "2026-08-21T10:02:00-05:00",
      aprobado: true,
      monto_mencionado: 25_000_000,
      texto: "Aprobado por 25 millones según la solicitud.",
    })
  })

  test("sin monto explícito, monto_mencionado es null", () => {
    expect(normalizarAprobacion(cruda("Aprobado.")).monto_mencionado).toBeNull()
  })

  test.todo("normalizarAprobacion marca 'Aprobado' correos con negación no contigua: 'No está aprobado' o 'No he aprobado' quedan como aprobado = true")
})

// ---------------------------------------------------------------------------------------------
// Archivos: directorio temporal con fixtures copiados
// ---------------------------------------------------------------------------------------------
let temporal = ""
let contador = 0
// Contenido de sol-001 leído una sola vez: cada caso temporal parte de esta copia en memoria.
const baseSol001: Record<string, string> = {}
for (const archivo of ["solicitud.json", "correo.json", "cotizacion.txt", "aprobacion.json"]) {
  baseSol001[archivo] = await readFile(join(rutaCaso(process.cwd(), "sol-001"), archivo), "utf8")
}
const solicitudBase = JSON.parse(baseSol001["solicitud.json"] ?? "{}") as Record<string, unknown>

beforeAll(async () => {
  temporal = await mkdtemp(join(tmpdir(), "reto03-fuentes-"))
  await cp("fixtures", join(temporal, "fixtures"), { recursive: true })
})
afterAll(() => rm(temporal, { recursive: true, force: true }))

/** Crea un caso nuevo copiando sol-001 y aplicando `cambios`: texto = reemplaza, null = elimina. */
async function crearCaso(cambios: Record<string, string | null> = {}): Promise<string> {
  const caso = `caso-${++contador}`
  const destino = rutaCaso(temporal, caso)
  await mkdir(destino, { recursive: true })
  const archivos = { ...baseSol001, ...cambios }
  for (const [archivo, contenido] of Object.entries(archivos)) {
    if (contenido !== null) await writeFile(join(destino, archivo), contenido)
  }
  return caso
}
const solicitudCon = (cambios: Record<string, unknown>): string => JSON.stringify({ ...solicitudBase, ...cambios })
async function mensajeDe(promesa: Promise<unknown>): Promise<string> {
  try {
    await promesa
  } catch (error) {
    return (error as Error).message
  }
  throw new Error("se esperaba un error y la operación terminó bien")
}

describe("rutaCaso", () => {
  test("une directorio, fixtures/reto-03/solicitudes y el caso", () => {
    expect(rutaCaso("base", "sol-001")).toBe(join("base", "fixtures", "reto-03", "solicitudes", "sol-001"))
  })
})

describe("cargarPaquete · casos reales y paquete completo", () => {
  test("sol-001 trae todos los documentos y ningún faltante", async () => {
    const p = await cargarPaquete(temporal, "sol-001")
    expect(p.faltantes).toEqual([])
    expect(p.correo).toEqual({ id: "sol-001-correo", de: "juan.camargo@periferia-ficticia.com", asunto: "Solicitud de orden de compra SOL-001 - Renovación licencias antivirus corporati", fecha: "2026-08-20T09:00:00-05:00" })
    expect(p.solicitud).toMatchObject({ solicitud_id: "SOL-2026-001", cantidad: 120, valor_unitario: 95_000, valor_total: 11_400_000, moneda: "COP" })
    expect(p.cotizacion?.total).toBe(11_400_000)
    expect(p.aprobacion).toMatchObject({ de: "mlopez@periferia-ficticia.com", aprobado: true, monto_mencionado: null })
    expect(p.factura).toBeNull()
  })

  test("sol-005 trae la factura legible; sol-004 el monto aprobado explícito", async () => {
    expect((await cargarPaquete(temporal, "sol-005")).factura).toEqual({ numero: "FC-88231", fecha: "2026-08-10", total: 3_200_000 })
    expect((await cargarPaquete(temporal, "sol-004")).aprobacion?.monto_mencionado).toBe(25_000_000)
  })

  test("sol-006 no trae NIT, IVA ni condiciones de pago en la solicitud", async () => {
    const p = await cargarPaquete(temporal, "sol-006")
    expect(p.solicitud.proveedor_nit).toBeUndefined()
    expect(p.solicitud.indicador_iva).toBeUndefined()
    expect(p.solicitud.condiciones_pago).toBeUndefined()
    expect(p.faltantes).toEqual([])
  })

  test("los montos como texto en formato colombiano se normalizan a número", async () => {
    const caso = await crearCaso({ "solicitud.json": solicitudCon({ cantidad: "120", valor_unitario: "COP 95.000", valor_total: "11.400.000" }) })
    const p = await cargarPaquete(temporal, caso)
    expect(p.solicitud).toMatchObject({ cantidad: 120, valor_unitario: 95_000, valor_total: 11_400_000 })
  })

  test("la fecha de solicitud con hora es válida", async () => {
    const caso = await crearCaso({ "solicitud.json": solicitudCon({ fecha_solicitud: "2026-08-20T09:00:00-05:00" }) })
    expect((await cargarPaquete(temporal, caso)).solicitud.fecha_solicitud).toBe("2026-08-20T09:00:00-05:00")
  })

  test("cargar es de solo lectura y repetible (mismo resultado en dos lecturas)", async () => {
    expect(await cargarPaquete(temporal, "sol-004")).toEqual(await cargarPaquete(temporal, "sol-004"))
  })
})

describe("cargarPaquete · rutas de error", () => {
  test("caso inexistente → 'el caso … no existe'", async () => {
    expect(await mensajeDe(cargarPaquete(temporal, "sol-999"))).toBe('el caso "sol-999" no existe')
  })

  test("correo sin solicitud → pide la solicitud al solicitante", async () => {
    const caso = await crearCaso({ "solicitud.json": null })
    expect(await mensajeDe(cargarPaquete(temporal, caso))).toBe("falta la solicitud (solicitud.json): pídala al solicitante")
  })

  test("solicitud.json malformado → error con el nombre del archivo", async () => {
    const caso = await crearCaso({ "solicitud.json": "{ no es json" })
    expect(await mensajeDe(cargarPaquete(temporal, caso))).toBe("el archivo solicitud.json no es un JSON válido: pida al solicitante que lo reenvíe")
  })

  test("solicitud.json vacío también es un JSON inválido", async () => {
    const caso = await crearCaso({ "solicitud.json": "" })
    expect(await mensajeDe(cargarPaquete(temporal, caso))).toContain("solicitud.json no es un JSON válido")
  })

  test.each(["descripcion", "centro_costo", "subarea", "proveedor_nombre", "solicitante", "solicitud_id", "moneda", "fecha_solicitud", "cantidad", "valor_unitario", "valor_total"])("falta el campo obligatorio %s", async (campo) => {
    const sin = { ...solicitudBase }
    delete sin[campo]
    const caso = await crearCaso({ "solicitud.json": JSON.stringify(sin) })
    const mensaje = await mensajeDe(cargarPaquete(temporal, caso))
    expect(mensaje).toStartWith("solicitud inválida: ")
    expect(mensaje).toContain(`${campo}:`)
  })

  test("varios campos faltantes se reportan juntos, separados por '; '", async () => {
    const caso = await crearCaso({ "solicitud.json": JSON.stringify({ ...solicitudBase, descripcion: undefined, subarea: undefined }) })
    const mensaje = await mensajeDe(cargarPaquete(temporal, caso))
    expect(mensaje).toContain("descripcion:")
    expect(mensaje).toContain("subarea:")
    expect(mensaje).toContain("; ")
  })

  test.each([
    ["cantidad negativa", { cantidad: -120 }, "cantidad: el monto debe ser mayor que cero (recibido -120)"],
    ["cantidad cero", { cantidad: 0 }, "cantidad: el monto debe ser mayor que cero (recibido 0)"],
    ["valor unitario negativo", { valor_unitario: -95_000 }, "valor_unitario: el monto debe ser mayor que cero"],
    ["valor total cero", { valor_total: 0 }, "valor_total: el monto debe ser mayor que cero"],
    ["valor total como texto cero", { valor_total: "0" }, 'el monto debe ser mayor que cero (recibido 0)'],
    ["monto no numérico", { valor_total: "mucho" }, 'valor_total: monto no numérico: "mucho"'],
    ["monto como texto negativo", { valor_total: "-100" }, 'monto no numérico: "-100"'],
    ["monto de tipo no soportado", { cantidad: true }, "cantidad:"],
    ["moneda de menos de 3 caracteres", { moneda: "CO" }, "moneda:"],
    ["fecha de solicitud inválida", { fecha_solicitud: "2026-13-45" }, "fecha_solicitud: fecha_solicitud inválida"],
    ["fecha de solicitud en otro formato", { fecha_solicitud: "20/08/2026" }, "fecha_solicitud inválida"],
    ["descripción vacía", { descripcion: "" }, "descripcion:"],
    ["centro de costo vacío", { centro_costo: "" }, "centro_costo:"],
  ])("solicitud inválida: %s", async (_titulo, cambios, esperado) => {
    const caso = await crearCaso({ "solicitud.json": solicitudCon(cambios) })
    const mensaje = await mensajeDe(cargarPaquete(temporal, caso))
    expect(mensaje).toStartWith("solicitud inválida: ")
    expect(mensaje).toContain(esperado)
  })

  test("un monto de 0,01 (positivo mínimo) sí es válido", async () => {
    const caso = await crearCaso({ "solicitud.json": solicitudCon({ cantidad: 1, valor_unitario: 0.01, valor_total: 0.01 }) })
    expect((await cargarPaquete(temporal, caso)).solicitud.valor_total).toBe(0.01)
  })

  test("correo.json malformado → error con el nombre del archivo", async () => {
    const caso = await crearCaso({ "correo.json": "[" })
    expect(await mensajeDe(cargarPaquete(temporal, caso))).toBe("el archivo correo.json no es un JSON válido: pida al solicitante que lo reenvíe")
  })

  test("correo.json sin los campos exigidos", async () => {
    const caso = await crearCaso({ "correo.json": JSON.stringify({ id: "x", de: "a@b.c" }) })
    expect(await mensajeDe(cargarPaquete(temporal, caso))).toBe("correo.json no tiene los campos id, de, asunto y fecha")
  })

  test("sin correo.json el paquete se arma con un id sintético y lo declara como faltante", async () => {
    const caso = await crearCaso({ "correo.json": null })
    const p = await cargarPaquete(temporal, caso)
    expect(p.faltantes).toEqual(["correo"])
    expect(p.correo).toEqual({ id: `${caso}-correo`, de: "", asunto: "", fecha: "" })
  })

  test("sin cotización → faltante 'cotizacion' y cotizacion null", async () => {
    const caso = await crearCaso({ "cotizacion.txt": null })
    const p = await cargarPaquete(temporal, caso)
    expect(p.cotizacion).toBeNull()
    expect(p.faltantes).toEqual(["cotizacion"])
  })

  test("cotización ilegible → faltante con el motivo", async () => {
    const caso = await crearCaso({ "cotizacion.txt": "COTIZACIÓN X\nsin totales" })
    const p = await cargarPaquete(temporal, caso)
    expect(p.cotizacion).toBeNull()
    expect(p.faltantes).toEqual(["cotizacion (la cotización no tiene un TOTAL legible)"])
  })

  test("sin aprobación → faltante 'aprobacion' y aprobacion null", async () => {
    const caso = await crearCaso({ "aprobacion.json": null })
    const p = await cargarPaquete(temporal, caso)
    expect(p.aprobacion).toBeNull()
    expect(p.faltantes).toEqual(["aprobacion"])
  })

  test("aprobacion.json malformado → error con el nombre del archivo", async () => {
    const caso = await crearCaso({ "aprobacion.json": "no es json" })
    expect(await mensajeDe(cargarPaquete(temporal, caso))).toBe("el archivo aprobacion.json no es un JSON válido: pida al solicitante que lo reenvíe")
  })

  test("aprobacion.json sin cuerpo → error con los campos esperados", async () => {
    const caso = await crearCaso({ "aprobacion.json": JSON.stringify({ de: "a@b.c", para: "d@e.f", fecha: "2026-08-21", asunto: "RE" }) })
    expect(await mensajeDe(cargarPaquete(temporal, caso))).toBe("aprobacion.json no tiene los campos de, para, fecha, asunto y cuerpo")
  })

  test("factura ilegible → faltante con el motivo y factura null", async () => {
    const caso = await crearCaso({ "factura.txt": "FACTURA sin datos" })
    const p = await cargarPaquete(temporal, caso)
    expect(p.factura).toBeNull()
    expect(p.faltantes).toEqual(["factura (la factura no tiene número, fecha o total legibles)"])
  })

  test("varios documentos ausentes se acumulan en orden: correo, cotización, aprobación", async () => {
    const caso = await crearCaso({ "correo.json": null, "cotizacion.txt": null, "aprobacion.json": null })
    expect((await cargarPaquete(temporal, caso)).faltantes).toEqual(["correo", "cotizacion", "aprobacion"])
  })

  test("un error de E/S (no ENOENT) falla cerrado y no se toma por 'archivo inexistente'", async () => {
    // factura.txt es un directorio: readFile falla con EISDIR. Si se tratara como "no existe" se
    // omitiría RC8 y una OC retroactiva se crearía sin la confirmación exigida.
    const caso = await crearCaso()
    await mkdir(join(rutaCaso(temporal, caso), "factura.txt"))
    expect(await mensajeDe(cargarPaquete(temporal, caso))).toContain("no se pudo leer factura.txt")
  })

  test("un caso con solo la carpeta vacía → el caso no existe", async () => {
    await mkdir(rutaCaso(temporal, "vacio"), { recursive: true })
    expect(await mensajeDe(cargarPaquete(temporal, "vacio"))).toBe('el caso "vacio" no existe')
  })
})

describe("leerAprobacionCruda", () => {
  test("lee la aprobación de un caso real", async () => {
    const cruda = await leerAprobacionCruda(temporal, "sol-001")
    expect(cruda).toMatchObject({ de: "mlopez@periferia-ficticia.com", para: "juan.camargo@periferia-ficticia.com", cc: ["compras@periferia-ficticia.com"], fecha: "2026-08-21T10:02:00-05:00" })
    expect(cruda?.cuerpo).toStartWith("Aprobado, proceder")
  })

  test("sin archivo → null (no lanza)", async () => {
    const caso = await crearCaso({ "aprobacion.json": null })
    expect(await leerAprobacionCruda(temporal, caso)).toBeNull()
  })

  test("caso inexistente → null", async () => {
    expect(await leerAprobacionCruda(temporal, "no-existe")).toBeNull()
  })

  test("'cc' es opcional", async () => {
    const caso = await crearCaso({ "aprobacion.json": JSON.stringify({ de: "a@b.c", para: "d@e.f", fecha: "2026-08-21", asunto: "RE", cuerpo: "Aprobado" }) })
    const cruda = await leerAprobacionCruda(temporal, caso)
    expect(cruda?.cc).toBeUndefined()
    expect(cruda?.cuerpo).toBe("Aprobado")
  })

  test("JSON malformado → error en español con el nombre del archivo", async () => {
    const caso = await crearCaso({ "aprobacion.json": "{" })
    expect(await mensajeDe(leerAprobacionCruda(temporal, caso))).toContain("aprobacion.json no es un JSON válido")
  })

  test.each([["de"], ["para"], ["fecha"], ["asunto"], ["cuerpo"]])("falta el campo %s → error con la lista de campos", async (campo) => {
    const completo: Record<string, unknown> = { de: "a@b.c", para: "d@e.f", fecha: "2026-08-21", asunto: "RE", cuerpo: "Aprobado" }
    delete completo[campo]
    const caso = await crearCaso({ "aprobacion.json": JSON.stringify(completo) })
    expect(await mensajeDe(leerAprobacionCruda(temporal, caso))).toBe("aprobacion.json no tiene los campos de, para, fecha, asunto y cuerpo")
  })

  test("campo con tipo equivocado (cuerpo numérico) → error de estructura", async () => {
    const caso = await crearCaso({ "aprobacion.json": JSON.stringify({ de: "a@b.c", para: "d@e.f", fecha: "2026-08-21", asunto: "RE", cuerpo: 1 }) })
    expect(await mensajeDe(leerAprobacionCruda(temporal, caso))).toContain("no tiene los campos")
  })

  test("un aprobacion.json ilegible por E/S (es un directorio) falla cerrado", async () => {
    const caso = await crearCaso({ "aprobacion.json": null })
    await mkdir(join(rutaCaso(temporal, caso), "aprobacion.json"))
    expect(await mensajeDe(leerAprobacionCruda(temporal, caso))).toContain("no se pudo leer aprobacion.json")
  })
})

describe("cargarMaestros", () => {
  test("carga los 4 maestros de fixtures", async () => {
    const m = await cargarMaestros(temporal)
    expect(m.proveedores).toHaveLength(5)
    expect(m.centros.map((c) => c.centro_costo)).toEqual(["CC-1010", "CC-2020", "CC-3030"])
    expect(m.indicadoresIva.map((i) => i.codigo)).toEqual(["C0", "C1", "C2"])
    expect(m.condicionesPago.map((c) => c.codigo)).toEqual(["Z000", "Z015", "Z030", "Z060"])
  })

  test("un maestro con estructura equivocada falla con su nombre de archivo", async () => {
    const aislado = await mkdtemp(join(tmpdir(), "reto03-maestros-"))
    try {
      await cp("fixtures", join(aislado, "fixtures"), { recursive: true })
      await writeFile(join(aislado, "fixtures", "reto-03", "maestros", "proveedores.json"), JSON.stringify([{ codigo_sap: "1" }]))
      expect(await mensajeDe(cargarMaestros(aislado))).toBe("el maestro proveedores.json no tiene la estructura esperada")
    } finally {
      await rm(aislado, { recursive: true, force: true })
    }
  })

  test("un maestro con JSON malformado falla con mensaje en español", async () => {
    const aislado = await mkdtemp(join(tmpdir(), "reto03-maestros-"))
    try {
      await cp("fixtures", join(aislado, "fixtures"), { recursive: true })
      await writeFile(join(aislado, "fixtures", "reto-03", "maestros", "centros-costo.json"), "{")
      expect(await mensajeDe(cargarMaestros(aislado))).toContain("centros-costo.json no es un JSON válido")
    } finally {
      await rm(aislado, { recursive: true, force: true })
    }
  })
})
