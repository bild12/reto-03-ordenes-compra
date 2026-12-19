// Normalizadores puros (src/dominio/normalizar.ts) y construcción del payload de la OC
// (src/dominio/payload.ts): valores límite, ramas de error y huella de integridad.
import { describe, expect, test } from "bun:test"
import { validarPaquete } from "../src/dominio/controles.ts"
import { contenidoEvidencia, sha256 } from "../src/dominio/evidencia.ts"
import { cargarMaestros, cargarPaquete, leerAprobacionCruda, type AprobacionCruda, type Paquete } from "../src/dominio/fuentes.ts"
import {
  derivarUnidad,
  fechaLocal,
  formatearMonto,
  normalizarNit,
  normalizarNombreProveedor,
  normalizarTexto,
  parsearMonto,
  PATRON_CASO,
  sumarDias,
  textoBreve,
} from "../src/dominio/normalizar.ts"
import { construirOrden, huellaCritica, type OrdenCompra } from "../src/dominio/payload.ts"

describe("parsearMonto", () => {
  test.each([
    ["COP 11.400.000", 11_400_000],
    ["COP11.400.000", 11_400_000],
    ["$ 1.000.000", 1_000_000],
    ["1.850.000,50", 1_850_000.5],
    ["1,5", 1.5],
    ["1.000", 1000],
    ["1000000", 1_000_000],
    ["0", 0],
    ["  7  ", 7],
    ["USD 12,25", 12.25],
  ])("texto %j → %p", (texto, esperado) => {
    expect(parsearMonto(texto)).toBe(esperado)
  })

  test.each([
    ["vacío", ""],
    ["sin dígitos", "once millones"],
    ["negativo escrito", "-5"],
    ["separador de miles anglosajón", "1,000,000"],
    ["punto decimal anglosajón", "1.5"],
    ["grupos de miles mal formados", "12.34.567"],
    ["último grupo de miles incompleto", "1.000.00"],
    ["coma final sin decimales", "1000,"],
  ])("rechaza %s (%j) → null", (_titulo, texto) => {
    expect(parsearMonto(texto)).toBeNull()
  })

  test("los números pasan tal cual (la positividad la exige el esquema de la solicitud, no el parser)", () => {
    expect(parsearMonto(95000)).toBe(95000)
    expect(parsearMonto(0)).toBe(0)
    expect(parsearMonto(-5)).toBe(-5)
    expect(parsearMonto(12.5)).toBe(12.5)
  })

  test.each([[Number.NaN], [Number.POSITIVE_INFINITY], [Number.NEGATIVE_INFINITY]])("número no finito %p → null", (valor) => {
    expect(parsearMonto(valor)).toBeNull()
  })

  test.each([[null], [undefined], [{}], [[]], [true]])("tipo no soportado %p → null", (valor) => {
    expect(parsearMonto(valor)).toBeNull()
  })

  test.todo("parsearMonto('1e6') devuelve 16 (borra las letras y deja '16') en vez de rechazar el texto")
  test.todo("parsearMonto('12 abc 3') devuelve 123 (borra letras y espacios intermedios) en vez de rechazar el texto")
})

describe("formatearMonto", () => {
  test.each([
    [11_400_000, "11.400.000"],
    [1_000_000_000, "1.000.000.000"],
    [1000, "1.000"],
    [0, "0"],
    [-5000, "-5.000"],
    [1234.5, "1.234,5"],
    [1234.567, "1.234,57"],
  ])("%p → %j (formato es-CO, máximo 2 decimales)", (valor, esperado) => {
    expect(formatearMonto(valor)).toBe(esperado)
  })

  test("ida y vuelta: lo que se formatea se vuelve a parsear al mismo valor", () => {
    for (const valor of [1, 999, 1000, 95_000, 11_400_000, 1_850_000.5]) {
      expect(parsearMonto(formatearMonto(valor))).toBe(valor)
    }
  })
})

describe("normalizarNit", () => {
  test.each([
    ["900.555.111-2", "900555111"],
    ["900555111-2", "900555111"],
    ["900555111", "900555111"],
    [" 900 555 111 ", "900555111"],
    ["NIT 900.555.111", "900555111"],
    ["901.222.333-1", "901222333"],
  ])("%j → %j", (nit, esperado) => {
    expect(normalizarNit(nit)).toBe(esperado)
  })

  test.each([[undefined], [null], [""], ["abc"], ["-2"], ["---"]])("%p → null", (nit) => {
    expect(normalizarNit(nit)).toBeNull()
  })
})

describe("normalizarTexto y normalizarNombreProveedor", () => {
  test("minúsculas, sin tildes y sin espacios dobles", () => {
    expect(normalizarTexto("  María   LÓPEZ  ")).toBe("maria lopez")
    expect(normalizarTexto("Ñandú")).toBe("nandu")
    expect(normalizarTexto("")).toBe("")
  })

  test.each([
    ["TecnoSuministros S.A.S.", "tecnosuministros"],
    ["tecnosuministros sas", "tecnosuministros"],
    ["Papelería Central Ltda.", "papeleria central"],
    ["Mobiliario Andino S.A.", "mobiliario andino"],
    ["Consultores Ágiles, S.A.S.", "consultores agiles"],
  ])("%j → %j", (nombre, esperado) => {
    expect(normalizarNombreProveedor(nombre)).toBe(esperado)
  })

  test("dos escrituras del mismo proveedor coinciden y dos proveedores distintos no", () => {
    expect(normalizarNombreProveedor("PAPELERIA CENTRAL LTDA")).toBe(normalizarNombreProveedor("Papelería Central Ltda."))
    expect(normalizarNombreProveedor("Cloud Andina S.A.S.")).not.toBe(normalizarNombreProveedor("Mobiliario Andino S.A."))
  })
})

describe("fechaLocal", () => {
  test.each([
    ["2026-08-26", "2026-08-26"],
    [" 2026-08-26 ", "2026-08-26"],
    ["2026-08-26T21:45:00-05:00", "2026-08-26"],
    ["2026-08-26T00:00:01-05:00", "2026-08-26"],
    ["2026-08-26T23:59:59-05:00", "2026-08-26"],
    ["2024-02-29", "2024-02-29"],
  ])("%j → %j (fecha calendario del documento)", (valor, esperado) => {
    expect(fechaLocal(valor)).toBe(esperado)
  })

  test.each([[null], [undefined], [""], ["texto"], ["26-08-2026"], ["2026-8-26"], ["2026-13-45"], ["2026-00-10"], ["2026-08-32"]])("%p → null", (valor) => {
    expect(fechaLocal(valor)).toBeNull()
  })

  test.todo("fechaLocal acepta fechas de calendario inexistentes como '2026-02-30' y '2026-02-29' (año no bisiesto)")
  test.todo("fechaLocal no convierte un instante UTC a hora de Bogotá: '2026-08-27T02:00:00Z' (21:00 del 26 en Bogotá) devuelve 2026-08-27")
})

describe("sumarDias", () => {
  test.each([
    ["2026-08-18", 30, "2026-09-17"],
    ["2026-08-20", 0, "2026-08-20"],
    ["2026-08-20", 1, "2026-08-21"],
    ["2026-08-20", -1, "2026-08-19"],
    ["2026-08-31", 1, "2026-09-01"],
    ["2026-12-31", 1, "2027-01-01"],
    ["2026-01-01", -1, "2025-12-31"],
    ["2026-02-28", 1, "2026-03-01"],
    ["2028-02-28", 1, "2028-02-29"],
    ["2028-02-29", 366, "2029-03-01"],
  ])("%s %+i días → %s", (fecha, dias, esperado) => {
    expect(sumarDias(fecha, dias)).toBe(esperado)
  })

  test("una fecha que no es calendario lanza RangeError (el llamador solo pasa fechas ya validadas)", () => {
    expect(() => sumarDias("no-es-fecha", 1)).toThrow(RangeError)
  })
})

describe("textoBreve (texto breve SAP)", () => {
  test("lo que cabe en el límite se devuelve igual, con espacios colapsados y recortado", () => {
    expect(textoBreve("Papelería y tóner", 40)).toBe("Papelería y tóner")
    expect(textoBreve("  Muchos    espacios   aquí  ", 40)).toBe("Muchos espacios aquí")
    expect(textoBreve("", 40)).toBe("")
  })

  test("exactamente en el límite no se corta; un carácter más sí", () => {
    const exacto = `${"a".repeat(19)} ${"b".repeat(20)}`
    expect(exacto).toHaveLength(40)
    expect(textoBreve(exacto, 40)).toBe(exacto)
    const largo = `${"a".repeat(25)} ${"b".repeat(20)}`
    expect(textoBreve(largo, 40)).toBe("a".repeat(25))
  })

  test.each([
    ["Bolsa de 100 horas de arquitectura de nube para migración", "Bolsa de 100 horas de arquitectura"],
    ["Licencia anual herramienta de pruebas automatizadas, 5 usuarios", "Licencia anual herramienta de pruebas"],
    ["Renovación licencias antivirus corporativo 120 puestos, vigencia 12 meses", "Renovación licencias antivirus"],
  ])("%j → %j (sin palabras partidas ni conectores al final)", (texto, esperado) => {
    const corto = textoBreve(texto, 40)
    expect(corto).toBe(esperado)
    expect(corto.length).toBeLessThanOrEqual(40)
  })

  test("una palabra única más larga que el límite se corta en el límite", () => {
    expect(textoBreve("x".repeat(41), 40)).toBe("x".repeat(40))
  })

  test("límites pequeños: respeta el máximo", () => {
    expect(textoBreve("hola mundo", 4)).toBe("hola")
    expect(textoBreve("aaaa bbbb cccc", 9)).toBe("aaaa bbbb")
    expect(textoBreve("aaaa bbbb cccc", 8)).toBe("aaaa bbb")
  })

  test("nunca supera el límite, para cualquier longitud de entrada", () => {
    const base = "Servicio de mantenimiento preventivo para equipos de cómputo de la sede principal"
    for (let limite = 5; limite <= 60; limite++) {
      const resultado = textoBreve(base, limite)
      expect(resultado.length).toBeLessThanOrEqual(limite)
      expect(base.replace(/\s+/g, " ").startsWith(resultado)).toBe(true)
    }
  })

  test("al cortar, elimina conectores y puntuación finales encadenados", () => {
    expect(textoBreve("Servicio de soporte técnico para la sede y de la oficina central", 33)).toBe("Servicio de soporte técnico")
    expect(textoBreve("Compra de equipos, - de oficina para el área administrativa", 22)).toBe("Compra de equipos")
  })
})

describe("derivarUnidad", () => {
  test.each<[string, "UN" | "H" | "MES"]>([
    ["Bolsa de 100 horas de arquitectura", "H"],
    ["Una HORA de trabajo", "H"],
    ["Tarifa por hora", "H"],
    ["Hora-hombre", "H"],
    ["Servicio mensual de aseo", "MES"],
    ["Mensualidad de hosting", "MES"],
    ["Pago por mes", "MES"],
    ["Licencias antivirus, vigencia 12 meses", "UN"],
    ["Soporte semanal", "UN"],
    ["Papelería y tóner", "UN"],
    ["", "UN"],
  ])("%j → %s", (descripcion, unidad) => {
    expect(derivarUnidad(descripcion)).toBe(unidad)
  })

  test("si menciona horas y mensual, gana la hora (orden de la regla)", () => {
    expect(derivarUnidad("Soporte mensual de 10 horas")).toBe("H")
  })

  test("'horario' no se confunde con 'horas' (palabra completa)", () => {
    expect(derivarUnidad("Servicio de horario extendido")).toBe("UN")
  })

  test.todo("derivarUnidad clasifica por cualquier mención de 'horas' o 'mensual' en la descripción: 'Licencias, soporte en horas hábiles' se clasifica como H y 'Equipos con garantía mensual' como MES")
})

describe("PATRON_CASO", () => {
  test.each([["sol-001"], ["a"], ["0"], ["caso-con-guiones-2"], ["a".repeat(64)]])("acepta %j", (caso) => {
    expect(PATRON_CASO.test(caso)).toBe(true)
  })

  test.each([
    ["vacío", ""],
    ["empieza con guion", "-sol"],
    ["mayúsculas", "SOL-001"],
    ["subida de directorio", "../maestros"],
    ["subida de directorio solo", ".."],
    ["barra", "sol/001"],
    ["barra invertida", "sol\\001"],
    ["guion bajo", "sol_001"],
    ["espacio", "sol 001"],
    ["punto", "sol.001"],
    ["salto de línea final", "sol-001\n"],
    ["65 caracteres", "a".repeat(65)],
    ["tilde", "sól-001"],
  ])("rechaza %s (%j)", (_titulo, caso) => {
    expect(PATRON_CASO.test(caso)).toBe(false)
  })
})

// ---------------------------------------------------------------------------------------------
// payload.ts
// ---------------------------------------------------------------------------------------------
const raiz = process.cwd()
const maestros = await cargarMaestros(raiz)

async function preparar(caso: string): Promise<{ paquete: Paquete; cruda: AprobacionCruda }> {
  const cruda = await leerAprobacionCruda(raiz, caso)
  if (!cruda) throw new Error(`el fixture ${caso} no tiene aprobación`)
  return { paquete: await cargarPaquete(raiz, caso), cruda }
}

async function ordenDe(caso: string): Promise<OrdenCompra> {
  const { paquete, cruda } = await preparar(caso)
  const resultado = construirOrden(paquete, validarPaquete(paquete, maestros), cruda)
  if ("error" in resultado) throw new Error(resultado.error)
  return resultado.orden
}

describe("construirOrden · casos felices", () => {
  test("sol-001: la orden refleja la solicitud, el maestro y la aprobación", async () => {
    const { paquete, cruda } = await preparar("sol-001")
    const resultado = construirOrden(paquete, validarPaquete(paquete, maestros), cruda)
    if ("error" in resultado) throw new Error(resultado.error)
    const { orden } = resultado
    expect(orden.referencia).toEqual({ solicitud_id: "SOL-2026-001", correo_id: "sol-001-correo", cotizacion_ref: "COT-TS-2026-0451" })
    expect(orden.sociedad).toBe("1000")
    expect(orden.organizacion_compras).toBe("1000")
    expect(orden.proveedor).toEqual({ codigo_sap: "100234", nit: "900555111", nombre: "TecnoSuministros S.A.S." })
    expect(orden.moneda).toBe("COP")
    expect(orden.condiciones_pago).toBe("Z030")
    expect(orden.aprobador.email).toBe("mlopez@periferia-ficticia.com")
    expect(orden.aprobador.fecha_aprobacion).toBe("2026-08-21")
    expect(orden.aprobador.evidencia_sha256).toBe(sha256(contenidoEvidencia("SOL-2026-001", cruda)))
    expect(orden.aprobador.evidencia_sha256).toMatch(/^[0-9a-f]{64}$/)
    expect(orden.posiciones).toEqual([{
      numero: 10,
      descripcion: "Renovación licencias antivirus",
      cantidad: 120,
      unidad: "UN",
      precio_unitario: 95_000,
      centro_costo: "CC-1010",
      subarea: "Infraestructura",
      indicador_iva: "C1",
    }])
    expect(orden.excepciones).toEqual([])
  })

  test("la descripción larga se recorta al texto breve SAP y la trazabilidad conserva el texto completo", async () => {
    const { paquete, cruda } = await preparar("sol-001")
    const resultado = construirOrden(paquete, validarPaquete(paquete, maestros), cruda)
    if ("error" in resultado) throw new Error(resultado.error)
    expect(resultado.orden.posiciones[0]?.descripcion.length).toBeLessThanOrEqual(40)
    const traza = resultado.trazabilidad["posiciones[0].descripcion"]
    expect(traza?.fuente).toBe("derivado")
    expect(traza?.nota).toContain(paquete.solicitud.descripcion)
  })

  test("una descripción que ya cabe se traza como 'solicitud' y no como derivada", async () => {
    const { paquete, cruda } = await preparar("sol-005")
    const resultado = construirOrden(paquete, validarPaquete(paquete, maestros), cruda)
    if ("error" in resultado) throw new Error(resultado.error)
    expect(resultado.orden.posiciones[0]?.descripcion).toBe("Papelería y tóner para el trimestre")
    expect(resultado.trazabilidad["posiciones[0].descripcion"]).toEqual({ fuente: "solicitud" })
  })

  test("sol-004: unidad H por 'horas' y la confirmación RC5 viaja como excepción sin confirmar", async () => {
    const orden = await ordenDe("sol-004")
    expect(orden.posiciones[0]?.unidad).toBe("H")
    expect(orden.posiciones[0]?.descripcion).toBe("Bolsa de 100 horas de arquitectura")
    expect(orden.excepciones).toHaveLength(1)
    expect(orden.excepciones[0]).toMatchObject({ codigo: "RC5", confirmado_por: null })
    expect(orden.excepciones[0]?.detalle).toContain("6,00 %")
  })

  test("sol-005: la OC retroactiva lleva la excepción RC8", async () => {
    const orden = await ordenDe("sol-005")
    expect(orden.excepciones.map((e) => e.codigo)).toEqual(["RC8"])
  })

  test("sol-006: IVA y condiciones de pago derivados del proveedor, con su trazabilidad", async () => {
    const { paquete, cruda } = await preparar("sol-006")
    const resultado = construirOrden(paquete, validarPaquete(paquete, maestros), cruda)
    if ("error" in resultado) throw new Error(resultado.error)
    expect(resultado.orden.condiciones_pago).toBe("Z030")
    expect(resultado.orden.posiciones[0]?.indicador_iva).toBe("C1")
    expect(resultado.trazabilidad.condiciones_pago?.fuente).toBe("derivado")
    expect(resultado.trazabilidad.condiciones_pago?.nota).toContain("RC7")
    expect(resultado.trazabilidad["posiciones[0].indicador_iva"]?.fuente).toBe("derivado")
    expect(resultado.trazabilidad["posiciones[0].indicador_iva"]?.nota).toContain("requiere confirmación")
    expect(resultado.orden.excepciones.map((e) => e.codigo)).toEqual(["RC6"])
  })

  test("sol-001: campos informados por la solicitud se trazan como 'solicitud'", async () => {
    const { paquete, cruda } = await preparar("sol-001")
    const resultado = construirOrden(paquete, validarPaquete(paquete, maestros), cruda)
    if ("error" in resultado) throw new Error(resultado.error)
    expect(resultado.trazabilidad.condiciones_pago).toEqual({ fuente: "solicitud" })
    expect(resultado.trazabilidad["posiciones[0].indicador_iva"]).toEqual({ fuente: "solicitud" })
    expect(resultado.trazabilidad["referencia.cotizacion_ref"]).toEqual({ fuente: "cotizacion" })
  })

  test("sin cotización la referencia es null y la trazabilidad lo advierte", async () => {
    const { paquete, cruda } = await preparar("sol-001")
    const validacion = validarPaquete(paquete, maestros)
    paquete.cotizacion = null
    const resultado = construirOrden(paquete, validacion, cruda)
    if ("error" in resultado) throw new Error(resultado.error)
    expect(resultado.orden.referencia.cotizacion_ref).toBeNull()
    expect(resultado.trazabilidad["referencia.cotizacion_ref"]).toEqual({ fuente: "derivado", nota: "sin cotización" })
  })

  test("la moneda se normaliza a mayúsculas y USD es válida", async () => {
    const { paquete, cruda } = await preparar("sol-001")
    const validacion = validarPaquete(paquete, maestros)
    paquete.solicitud.moneda = "usd"
    const resultado = construirOrden(paquete, validacion, cruda)
    if ("error" in resultado) throw new Error(resultado.error)
    expect(resultado.orden.moneda).toBe("USD")
  })

  test("la evidencia cambia si cambia el correo de aprobación", async () => {
    const { paquete, cruda } = await preparar("sol-001")
    const validacion = validarPaquete(paquete, maestros)
    const a = construirOrden(paquete, validacion, cruda)
    const b = construirOrden(paquete, validacion, { ...cruda, cuerpo: `${cruda.cuerpo} (editado)` })
    if ("error" in a || "error" in b) throw new Error("no debía fallar")
    expect(a.orden.aprobador.evidencia_sha256).not.toBe(b.orden.aprobador.evidencia_sha256)
  })

  test("la fecha de aprobación sin formato ISO reconocible se conserva tal cual", async () => {
    const { paquete, cruda } = await preparar("sol-001")
    const validacion = validarPaquete(paquete, maestros)
    if (paquete.aprobacion) paquete.aprobacion.fecha = "ayer"
    const resultado = construirOrden(paquete, validacion, cruda)
    if ("error" in resultado) throw new Error(resultado.error)
    expect(resultado.orden.aprobador.fecha_aprobacion).toBe("ayer")
  })

  test("es determinista: dos construcciones de la misma fuente producen la misma orden", async () => {
    expect(await ordenDe("sol-004")).toEqual(await ordenDe("sol-004"))
  })
})

describe("construirOrden · ramas de error", () => {
  test("validación con bloqueos → no construye y lista los códigos", async () => {
    const { paquete, cruda } = await preparar("sol-003")
    const resultado = construirOrden(paquete, validarPaquete(paquete, maestros), cruda)
    expect(resultado).toEqual({ error: "no se construye el payload: hay bloqueos (RC2, RC3)" })
  })

  test("sol-002 (proveedor inexistente) → error con RC1", async () => {
    const { paquete, cruda } = await preparar("sol-002")
    const resultado = construirOrden(paquete, validarPaquete(paquete, maestros), cruda)
    expect(resultado).toEqual({ error: "no se construye el payload: hay bloqueos (RC1)" })
  })

  test("validación apta pero sin proveedor derivado → 'faltan proveedor o aprobación válidos'", async () => {
    const { paquete, cruda } = await preparar("sol-001")
    const validacion = validarPaquete(paquete, maestros)
    delete validacion.derivados.proveedor
    expect(construirOrden(paquete, validacion, cruda)).toEqual({ error: "faltan proveedor o aprobación válidos" })
  })

  test("paquete sin aprobación → 'faltan proveedor o aprobación válidos'", async () => {
    const { paquete, cruda } = await preparar("sol-001")
    const validacion = validarPaquete(paquete, maestros)
    paquete.aprobacion = null
    expect(construirOrden(paquete, validacion, cruda)).toEqual({ error: "faltan proveedor o aprobación válidos" })
  })

  test.each([["EUR"], ["eur"], ["MXN"], ["PESOS"]])("moneda no soportada %j → error legible", async (moneda) => {
    const { paquete, cruda } = await preparar("sol-001")
    const validacion = validarPaquete(paquete, maestros)
    paquete.solicitud.moneda = moneda
    expect(construirOrden(paquete, validacion, cruda)).toEqual({ error: `moneda no soportada por SAP en este reto: ${moneda}` })
  })

  test("sin indicador de IVA en la solicitud ni derivado → error", async () => {
    const { paquete, cruda } = await preparar("sol-006")
    const validacion = validarPaquete(paquete, maestros)
    delete validacion.derivados.indicador_iva
    expect(construirOrden(paquete, validacion, cruda)).toEqual({ error: "no se pudo determinar indicador de IVA o condiciones de pago" })
  })

  test("sin condiciones de pago en la solicitud ni derivadas → error", async () => {
    const { paquete, cruda } = await preparar("sol-006")
    const validacion = validarPaquete(paquete, maestros)
    delete validacion.derivados.condiciones_pago
    expect(construirOrden(paquete, validacion, cruda)).toEqual({ error: "no se pudo determinar indicador de IVA o condiciones de pago" })
  })

  test.todo("indicador_iva o condiciones_pago vacíos ('') en la solicitud: RC6/RC7 los tratan como faltantes y derivan el valor del proveedor, pero construirOrden usa '??' (no trata '' como ausente) y falla con 'no se pudo determinar indicador de IVA o condiciones de pago'")

  test.each([
    ["cantidad cero", (p: Paquete) => { p.solicitud.cantidad = 0 }, "posiciones.0.cantidad"],
    ["cantidad negativa", (p: Paquete) => { p.solicitud.cantidad = -3 }, "posiciones.0.cantidad"],
    ["precio unitario negativo", (p: Paquete) => { p.solicitud.valor_unitario = -1 }, "posiciones.0.precio_unitario"],
  ])("la orden que no cumple el esquema SAP se rechaza (%s)", async (_titulo, alterar, campo) => {
    const { paquete, cruda } = await preparar("sol-001")
    const validacion = validarPaquete(paquete, maestros)
    alterar(paquete)
    const resultado = construirOrden(paquete, validacion, cruda)
    expect("error" in resultado).toBe(true)
    if ("error" in resultado) {
      expect(resultado.error).toContain("la OC no cumple el esquema SAP")
      expect(resultado.error).toContain(campo)
    }
  })

  test("precio unitario cero sí cumple el esquema (nonnegative)", async () => {
    const { paquete, cruda } = await preparar("sol-001")
    const validacion = validarPaquete(paquete, maestros)
    paquete.solicitud.valor_unitario = 0
    expect("error" in construirOrden(paquete, validacion, cruda)).toBe(false)
  })

  test.todo("las reglas RC no validan monedas_permitidas: una solicitud en EUR se valida como 'apta' y solo falla aquí, al construir la OC")
})

describe("huellaCritica", () => {
  const clonar = (o: OrdenCompra): OrdenCompra => structuredClone(o)
  const posicion = (o: OrdenCompra) => {
    const p = o.posiciones[0]
    if (!p) throw new Error("la orden no tiene posición")
    return p
  }

  test("es determinista y distinta entre casos", async () => {
    const a = await ordenDe("sol-001")
    expect(huellaCritica(a)).toBe(huellaCritica(clonar(a)))
    expect(huellaCritica(a)).toBe(huellaCritica(await ordenDe("sol-001")))
    expect(huellaCritica(a)).not.toBe(huellaCritica(await ordenDe("sol-004")))
  })

  test.each([
    ["la cantidad (monto)", (o: OrdenCompra) => { posicion(o).cantidad += 1 }],
    ["el precio unitario (monto)", (o: OrdenCompra) => { posicion(o).precio_unitario += 1 }],
    ["el proveedor", (o: OrdenCompra) => { o.proveedor.codigo_sap = "100310" }],
    ["el centro de costo", (o: OrdenCompra) => { posicion(o).centro_costo = "CC-2020" }],
    ["la subárea", (o: OrdenCompra) => { posicion(o).subarea = "Soporte" }],
    ["el indicador de IVA", (o: OrdenCompra) => { posicion(o).indicador_iva = "C0" }],
    ["la moneda", (o: OrdenCompra) => { o.moneda = "USD" }],
    ["las condiciones de pago", (o: OrdenCompra) => { o.condiciones_pago = "Z000" }],
    ["el aprobador", (o: OrdenCompra) => { o.aprobador.email = "dgarcia@periferia-ficticia.com" }],
    ["el sha256 de la evidencia", (o: OrdenCompra) => { o.aprobador.evidencia_sha256 = "0".repeat(64) }],
    ["la solicitud", (o: OrdenCompra) => { o.referencia.solicitud_id = "SOL-2026-999" }],
  ])("cambia si cambia %s", async (_titulo, alterar) => {
    const original = await ordenDe("sol-001")
    const alterada = clonar(original)
    alterar(alterada)
    expect(huellaCritica(alterada)).not.toBe(huellaCritica(original))
  })

  test("NO cambia si cambia solo la descripción de la posición", async () => {
    const original = await ordenDe("sol-001")
    const alterada = clonar(original)
    posicion(alterada).descripcion = "Texto breve redactado por el modelo"
    expect(huellaCritica(alterada)).toBe(huellaCritica(original))
  })

  test("NO cambia si cambian referencias informativas (correo, cotización) o las excepciones", async () => {
    const original = await ordenDe("sol-004")
    const alterada = clonar(original)
    alterada.referencia.correo_id = "otro-correo"
    alterada.referencia.cotizacion_ref = null
    alterada.excepciones = alterada.excepciones.map((e) => ({ ...e, confirmado_por: "analista (sesión x)" }))
    expect(huellaCritica(alterada)).toBe(huellaCritica(original))
  })

  test("el orden de los campos del objeto no altera la huella", async () => {
    const original = await ordenDe("sol-001")
    const reordenada = JSON.parse(JSON.stringify({ posiciones: original.posiciones, moneda: original.moneda, proveedor: original.proveedor, condiciones_pago: original.condiciones_pago, aprobador: original.aprobador, referencia: original.referencia, sociedad: original.sociedad, organizacion_compras: original.organizacion_compras, excepciones: original.excepciones })) as OrdenCompra
    expect(huellaCritica(reordenada)).toBe(huellaCritica(original))
  })

  test("agregar una segunda posición cambia la huella", async () => {
    const original = await ordenDe("sol-001")
    const alterada = clonar(original)
    alterada.posiciones.push({ ...posicion(original), numero: 20 })
    expect(huellaCritica(alterada)).not.toBe(huellaCritica(original))
  })
})
