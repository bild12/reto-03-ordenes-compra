// Motor de controles RC1–RC10 (src/dominio/controles.ts): casos del PRD y valores límite.
// Los casos alterados se arman clonando un paquete real de fixtures/ y modificando solo el campo
// bajo prueba; nada se escribe en fixtures/.
import { describe, expect, test } from "bun:test"
import { buscarProveedor, MATRIZ, matrizComoMarkdown, validarPaquete, type CodigoRegla, type Hallazgo } from "../src/dominio/controles.ts"
import { cargarMaestros, cargarPaquete, type Cotizacion, type Aprobacion, type Paquete } from "../src/dominio/fuentes.ts"

const raiz = process.cwd()
const maestros = await cargarMaestros(raiz)
const CASOS = ["sol-001", "sol-002", "sol-003", "sol-004", "sol-005", "sol-006"] as const
const originales = new Map<string, Paquete>()
for (const caso of CASOS) originales.set(caso, await cargarPaquete(raiz, caso))

const codigos = (h: Hallazgo[]): string[] => h.map((x) => x.codigo)

/** Copia profunda de un paquete de fixtures; `mutar` modifica solo el campo bajo prueba. */
function clon(caso: (typeof CASOS)[number] = "sol-001", mutar?: (p: Paquete) => void): Paquete {
  const original = originales.get(caso)
  if (!original) throw new Error(`fixture ${caso} no cargado`)
  const copia = structuredClone(original)
  mutar?.(copia)
  return copia
}
function cotizacion(p: Paquete): Cotizacion {
  if (!p.cotizacion) throw new Error("el paquete no trae cotización")
  return p.cotizacion
}
function aprobacion(p: Paquete): Aprobacion {
  if (!p.aprobacion) throw new Error("el paquete no trae aprobación")
  return p.aprobacion
}
/** Deja la solicitud y la cotización con el mismo total (cantidad 1): aísla un solo control. */
function conTotal(p: Paquete, total: number): void {
  p.solicitud.cantidad = 1
  p.solicitud.valor_unitario = total
  p.solicitud.valor_total = total
  cotizacion(p).total = total
}
const validar = (p: Paquete, m = maestros) => validarPaquete(p, m)
const tiene = (h: Hallazgo[], codigo: CodigoRegla): boolean => h.some((x) => x.codigo === codigo)
const todas = (r: ReturnType<typeof validar>): string[] => [...codigos(r.bloqueos), ...codigos(r.confirmaciones)]

describe("los 6 casos del PRD (prueba dorada)", () => {
  const TODOS: CodigoRegla[] = ["RC1", "RC2", "RC3", "RC4", "RC5", "RC6", "RC7", "RC8", "RC9", "RC10"]
  type Fila = [caso: (typeof CASOS)[number], apta: boolean, bloqueos: string[], confirmaciones: string[], retroactiva: boolean]
  // Fuente: PRD §3.1 (O1–O4) y demo.ts. sol-003 además incumple RC3: ningún aprobador de CC-2020
  // tiene atribución para 74 M (tope máximo 30 M); el PRD exige RC2 y RC3 es consecuencia legítima.
  const filas: Fila[] = [
    ["sol-001", true, [], [], false],
    ["sol-002", false, ["RC1"], [], false],
    ["sol-003", false, ["RC2", "RC3"], [], false],
    ["sol-004", true, [], ["RC5"], false],
    ["sol-005", true, [], ["RC8"], true],
    ["sol-006", true, [], ["RC6"], false],
  ]

  test.each(filas)("%s → apta=%p, bloqueos=%j, confirmaciones=%j, retroactiva=%p", (caso, apta, bloqueos, confirmaciones, retroactiva) => {
    const r = validar(clon(caso))
    expect(r.apta).toBe(apta)
    expect(codigos(r.bloqueos)).toEqual(bloqueos)
    expect(codigos(r.confirmaciones)).toEqual(confirmaciones)
    expect(r.retroactiva).toBe(retroactiva)
  })

  test("cada control se evalúa una sola vez: aprobados + hallazgos no repiten códigos", () => {
    for (const caso of CASOS) {
      const r = validar(clon(caso))
      const aprobados = [...r.controles_aprobados]
      expect(new Set(aprobados).size).toBe(aprobados.length)
      // Un control con hallazgo no figura como aprobado (RC7 es la excepción: deriva y aprueba).
      for (const c of todas(r)) if (c !== "RC7") expect(aprobados).not.toContain(c as CodigoRegla)
    }
  })

  test("sol-001 aprueba los 10 controles y no deriva nada salvo el proveedor", () => {
    const r = validar(clon("sol-001"))
    expect([...r.controles_aprobados].sort()).toEqual([...TODOS].sort())
    expect(r.derivados).toEqual({ proveedor: { codigo_sap: "100234", nit: "900555111", nombre: "TecnoSuministros S.A.S.", fuente: "maestro.proveedores" } })
  })

  test("sol-002: el bloqueo RC1 indica el NIT buscado y no deriva proveedor", () => {
    const r = validar(clon("sol-002"))
    expect(r.bloqueos[0]?.detalle).toContain("no existe en el maestro")
    expect(r.bloqueos[0]?.detalle).toContain("NIT 901999000 de la solicitud")
    expect(r.derivados.proveedor).toBeUndefined()
    expect(r.controles_aprobados).not.toContain("RC1")
  })

  test("sol-003: RC2 nombra al aprobador inválido y a los válidos; RC3 recomienda escalar a la dirección", () => {
    const r = validar(clon("sol-003"))
    const rc2 = r.bloqueos.find((b) => b.codigo === "RC2")
    expect(rc2?.detalle).toContain("fvargas@periferia-ficticia.com no es aprobador del CC-2020")
    expect(rc2?.detalle).toContain("rtorres@periferia-ficticia.com")
    const rc3 = r.bloqueos.find((b) => b.codigo === "RC3")
    expect(rc3?.detalle).toContain("Ningún aprobador del CC-2020")
    expect(rc3?.recomendacion).toContain("Escalar a la dirección")
    expect([...r.controles_aprobados].sort()).toEqual(["RC1", "RC10", "RC4", "RC5", "RC6", "RC7", "RC8", "RC9"])
  })

  test("sol-004: RC5 informa 6,00 % y recomienda re-aprobar porque la cotización supera lo aprobado (25 M)", () => {
    const r = validar(clon("sol-004"))
    const rc5 = r.confirmaciones[0]
    expect(rc5?.detalle).toContain("desviación 6,00 %")
    expect(rc5?.detalle).toContain("tolerancia 2 %")
    expect(rc5?.recomendacion).toContain("El líder aprobó explícitamente 25.000.000")
    expect(rc5?.recomendacion).toContain("1.500.000")
    expect(r.controles_aprobados).not.toContain("RC5")
  })

  test("sol-005: RC8 cita la factura FC-88231 y la OC queda marcada retroactiva", () => {
    const r = validar(clon("sol-005"))
    expect(r.confirmaciones[0]?.detalle).toContain("FC-88231 (2026-08-10)")
    expect(r.confirmaciones[0]?.detalle).toContain("anterior a la solicitud (2026-08-27)")
    expect(r.controles_aprobados).not.toContain("RC8")
  })

  test("sol-006: deriva IVA C1 y condiciones Z030 desde el maestro del proveedor", () => {
    const r = validar(clon("sol-006"))
    expect(r.derivados.indicador_iva).toEqual({ valor: "C1", fuente: "maestro.proveedores.indicador_iva_default", nota: "IVA 19%" })
    expect(r.derivados.condiciones_pago).toEqual({ valor: "Z030", fuente: "maestro.proveedores.condiciones_pago_default", nota: "30 días fecha factura" })
    // sol-006 no trae NIT en la solicitud: el proveedor se encontró por el NIT de la cotización.
    expect(r.derivados.proveedor?.codigo_sap).toBe("100234")
    expect(r.controles_aprobados).toContain("RC7")
  })

  test("los hallazgos copian nombre, acción sugerida y responsable de la matriz", () => {
    const r = validar(clon("sol-002"))
    const h = r.bloqueos[0]
    expect(h?.regla).toBe("Proveedor existe en el maestro y está activo")
    expect(h?.accion_sugerida).toContain("Solicitar a Compras")
    expect(h?.responsable).toContain("Compras")
  })

  test("validarPaquete no muta el paquete ni los maestros", () => {
    const p = clon("sol-004")
    const antes = structuredClone(p)
    const maestrosAntes = structuredClone(maestros)
    validar(p)
    expect(p).toEqual(antes)
    expect(maestros).toEqual(maestrosAntes)
  })
})

describe("RC1 · proveedor existe y está activo", () => {
  test("NIT de la solicitud con puntos y dígito de verificación encuentra al proveedor", () => {
    const p = clon("sol-001", (x) => { x.solicitud.proveedor_nit = "900.555.111-2" })
    expect(buscarProveedor(p, maestros).proveedor?.codigo_sap).toBe("100234")
    expect(tiene(validar(p).bloqueos, "RC1")).toBe(false)
  })

  test("NIT sin dígito de verificación también", () => {
    const p = clon("sol-001", (x) => { x.solicitud.proveedor_nit = "900555111" })
    expect(buscarProveedor(p, maestros).proveedor?.nombre).toBe("TecnoSuministros S.A.S.")
  })

  test("NIT inexistente → bloquea con el NIT buscado", () => {
    const p = clon("sol-001", (x) => { x.solicitud.proveedor_nit = "999999999" })
    const r = validar(p)
    expect(codigos(r.bloqueos)).toContain("RC1")
    expect(r.bloqueos.find((b) => b.codigo === "RC1")?.detalle).toContain("NIT 999999999")
  })

  test("proveedor inactivo → bloquea mencionando 'inactivo' y su código SAP", () => {
    const p = clon("sol-001", (x) => { x.solicitud.proveedor_nit = "901777888"; cotizacion(x).nit = "901777888" })
    const r = validar(p)
    expect(r.apta).toBe(false)
    const rc1 = r.bloqueos.find((b) => b.codigo === "RC1")
    expect(rc1?.detalle).toContain("inactivo")
    expect(rc1?.detalle).toContain("100402")
    expect(r.derivados.proveedor).toBeUndefined()
  })

  test("la solicitud sin NIT usa el NIT de la cotización", () => {
    const p = clon("sol-001", (x) => { delete x.solicitud.proveedor_nit })
    const { proveedor, criterio } = buscarProveedor(p, maestros)
    expect(proveedor?.codigo_sap).toBe("100234")
    expect(criterio).toContain("de la cotización")
  })

  test("sin NIT en solicitud ni cotización busca por nombre normalizado (tildes, mayúsculas y sufijo societario)", () => {
    const p = clon("sol-001", (x) => {
      delete x.solicitud.proveedor_nit
      cotizacion(x).nit = null
      x.solicitud.proveedor_nombre = "  PAPELERIA central LTDA "
    })
    const { proveedor, criterio } = buscarProveedor(p, maestros)
    expect(proveedor?.codigo_sap).toBe("100118")
    expect(criterio).toContain("nombre normalizado")
  })

  test("sin NIT y con un nombre desconocido → RC1 bloquea indicando la búsqueda por nombre", () => {
    const p = clon("sol-001", (x) => {
      delete x.solicitud.proveedor_nit
      cotizacion(x).nit = null
      x.solicitud.proveedor_nombre = "Proveedor Fantasma S.A.S."
    })
    const r = validar(p)
    expect(r.bloqueos.find((b) => b.codigo === "RC1")?.detalle).toContain("nombre normalizado (no hay NIT)")
  })

  test("sin cotización y sin NIT también cae al nombre", () => {
    const p = clon("sol-001", (x) => { delete x.solicitud.proveedor_nit; x.cotizacion = null })
    expect(buscarProveedor(p, maestros).criterio).toContain("nombre normalizado")
    expect(buscarProveedor(p, maestros).proveedor?.codigo_sap).toBe("100234")
  })

  test("el NIT de la solicitud manda sobre el de la cotización", () => {
    const p = clon("sol-001", (x) => { cotizacion(x).nit = "901222333" })
    expect(buscarProveedor(p, maestros).proveedor?.codigo_sap).toBe("100234")
  })

  test("un maestro vacío no encuentra a nadie", () => {
    const vacio = { ...maestros, proveedores: [] }
    expect(codigos(validarPaquete(clon("sol-001"), vacio).bloqueos)).toContain("RC1")
  })

  test("el maestro puede desactivar al proveedor sin tocar el paquete", () => {
    const m = structuredClone(maestros)
    for (const prov of m.proveedores) if (prov.nit === "900555111") prov.activo = false
    expect(codigos(validarPaquete(clon("sol-001"), m).bloqueos)).toEqual(["RC1"])
  })
})

describe("RC2 · aprobación válida del centro de costo", () => {
  test("aprobador de otro centro de costo → bloquea", () => {
    const r = validar(clon("sol-001", (x) => { aprobacion(x).de = "fvargas@periferia-ficticia.com" }))
    expect(codigos(r.bloqueos)).toContain("RC2")
    expect(r.controles_aprobados).not.toContain("RC2")
  })

  test("el otro aprobador del mismo centro es válido", () => {
    const r = validar(clon("sol-001", (x) => { aprobacion(x).de = "dgarcia@periferia-ficticia.com" }))
    expect(tiene(r.bloqueos, "RC2")).toBe(false)
    expect(r.controles_aprobados).toContain("RC2")
  })

  test("el correo del aprobador se compara sin mayúsculas ni tildes", () => {
    const r = validar(clon("sol-001", (x) => { aprobacion(x).de = "MLÓPEZ@Periferia-Ficticia.com" }))
    expect(tiene(r.bloqueos, "RC2")).toBe(false)
  })

  test("sin correo de aprobación → bloquea", () => {
    const r = validar(clon("sol-001", (x) => { x.aprobacion = null }))
    expect(r.bloqueos.find((b) => b.codigo === "RC2")?.detalle).toContain("No hay correo de aprobación")
  })

  test("correo sin la palabra 'Aprobado' → bloquea", () => {
    const r = validar(clon("sol-001", (x) => { aprobacion(x).aprobado = false }))
    expect(r.bloqueos.find((b) => b.codigo === "RC2")?.detalle).toContain('no contiene la palabra "Aprobado"')
  })

  test("centro de costo inexistente → RC4 bloquea siempre y RC2/RC3 no se evalúan", () => {
    const r = validar(clon("sol-001", (x) => { x.solicitud.centro_costo = "CC-9999" }))
    expect(r.apta).toBe(false)
    expect(codigos(r.bloqueos)).toEqual(["RC4"])
    expect(r.bloqueos[0]?.detalle).toContain("CC-9999 no existe")
    expect(r.controles_aprobados).not.toContain("RC2")
    expect(r.controles_aprobados).not.toContain("RC3")
  })

  test("un centro de costo inexistente bloquea aunque la matriz declare RC4 como 'confirmacion'", () => {
    const laxa = structuredClone(MATRIZ)
    laxa.reglas.RC4.tipo = "confirmacion"
    const r = validarPaquete(clon("sol-001", (x) => { x.solicitud.centro_costo = "CC-9999" }), maestros, laxa)
    expect(codigos(r.bloqueos)).toEqual(["RC4"])
  })
})

describe("RC3 · tope del aprobador", () => {
  test("total exactamente igual al tope (50.000.000 de mlopez) → aprueba", () => {
    const r = validar(clon("sol-001", (x) => conTotal(x, 50_000_000)))
    expect(tiene(r.bloqueos, "RC3")).toBe(false)
    expect(r.controles_aprobados).toContain("RC3")
  })

  test("un peso por encima del tope → bloquea nombrando al aprobador y su tope", () => {
    const r = validar(clon("sol-001", (x) => conTotal(x, 50_000_001)))
    const rc3 = r.bloqueos.find((b) => b.codigo === "RC3")
    expect(rc3?.detalle).toContain("supera el tope de Mariana López Cárdenas")
    expect(rc3?.detalle).toContain("50.000.000")
    expect(r.controles_aprobados).not.toContain("RC3")
  })

  test("el mismo monto lo aprueba dgarcia (tope 200 M) pero no mlopez", () => {
    const comoDirector = validar(clon("sol-001", (x) => { conTotal(x, 120_000_000); aprobacion(x).de = "dgarcia@periferia-ficticia.com" }))
    expect(tiene(comoDirector.bloqueos, "RC3")).toBe(false)
    const comoGerente = validar(clon("sol-001", (x) => conTotal(x, 120_000_000)))
    expect(tiene(comoGerente.bloqueos, "RC3")).toBe(true)
  })

  test("justo en el tope máximo del centro con aprobador inválido: solo RC2, sin RC3", () => {
    const r = validar(clon("sol-003", (x) => conTotal(x, 30_000_000)))
    expect(codigos(r.bloqueos)).toEqual(["RC2"])
    expect(r.controles_aprobados).not.toContain("RC3")
  })

  test("un peso sobre el tope máximo del centro con aprobador inválido: RC2 y RC3", () => {
    const r = validar(clon("sol-003", (x) => conTotal(x, 30_000_001)))
    expect(codigos(r.bloqueos)).toEqual(["RC2", "RC3"])
  })

  test("sin aprobación y sin tope alcanzable por nadie: RC2 y RC3 se acumulan (no se detiene en el primero)", () => {
    const r = validar(clon("sol-001", (x) => { conTotal(x, 250_000_000); x.aprobacion = null }))
    expect(codigos(r.bloqueos)).toEqual(["RC2", "RC3"])
  })

  test.todo("RC3 compara el valor de la solicitud en su moneda (p. ej. USD) con topes definidos en COP: un total de 40.000 USD no debería aprobarse con tope de 50.000.000 COP")
})

describe("RC4 · subárea dentro del centro", () => {
  test("subárea válida de otro centro → bloquea e indica las subáreas válidas", () => {
    const r = validar(clon("sol-001", (x) => { x.solicitud.subarea = "Compras" }))
    const rc4 = r.bloqueos.find((b) => b.codigo === "RC4")
    expect(rc4?.detalle).toContain('"Compras" no pertenece al CC-1010')
    expect(rc4?.detalle).toContain("Infraestructura, Soporte, Desarrollo")
  })

  test("la subárea es sensible a mayúsculas (comparación exacta)", () => {
    expect(codigos(validar(clon("sol-001", (x) => { x.solicitud.subarea = "infraestructura" })).bloqueos)).toEqual(["RC4"])
  })
})

describe("RC5 · cotización vs solicitud (tolerancia 2 %)", () => {
  const TOTAL = 10_000_000
  const rc5 = (p: Paquete): boolean => tiene(validar(p).confirmaciones, "RC5")

  test.each([
    ["cotización mayor, justo en el 2 %", 10_200_000, false],
    ["cotización mayor, un peso por encima del 2 %", 10_200_001, true],
    ["cotización menor, justo en el 2 %", 9_800_000, false],
    ["cotización menor, un peso por debajo del 2 %", 9_799_999, true],
    ["cotización idéntica", 10_000_000, false],
  ])("%s (%i) → confirmación RC5 = %p", (_titulo, totalCotizacion, pide) => {
    const p = clon("sol-001", (x) => { conTotal(x, TOTAL); cotizacion(x).total = totalCotizacion })
    expect(rc5(p)).toBe(pide)
    expect(validar(p).controles_aprobados.includes("RC5")).toBe(!pide)
  })

  test("la desviación hacia abajo se informa con el signo omitido y la coma decimal", () => {
    const p = clon("sol-001", (x) => { conTotal(x, TOTAL); cotizacion(x).total = 9_000_000 })
    expect(validar(p).confirmaciones[0]?.detalle).toContain("desviación 10,00 %")
  })

  test("una desviación sin monto aprobado explícito no trae recomendación", () => {
    const p = clon("sol-001", (x) => { conTotal(x, TOTAL); cotizacion(x).total = 11_000_000 })
    expect(validar(p).confirmaciones[0]?.recomendacion).toBeUndefined()
  })

  test("la recomendación solo aparece si la cotización supera el monto aprobado por el líder", () => {
    const supera = clon("sol-001", (x) => { conTotal(x, TOTAL); cotizacion(x).total = 11_000_000; aprobacion(x).monto_mencionado = 10_000_000 })
    expect(validar(supera).confirmaciones[0]?.recomendacion).toContain("re-aprobación")
    const cubierta = clon("sol-001", (x) => { conTotal(x, TOTAL); cotizacion(x).total = 11_000_000; aprobacion(x).monto_mencionado = 11_000_000 })
    expect(validar(cubierta).confirmaciones[0]?.recomendacion).toBeUndefined()
    const menor = clon("sol-001", (x) => { conTotal(x, TOTAL); cotizacion(x).total = 9_000_000; aprobacion(x).monto_mencionado = 10_000_000 })
    expect(validar(menor).confirmaciones[0]?.recomendacion).toBeUndefined()
  })

  test("sin cotización → pide confirmación y no puede aprobar RC5", () => {
    const r = validar(clon("sol-001", (x) => { x.cotizacion = null }))
    expect(r.confirmaciones.find((c) => c.codigo === "RC5")?.detalle).toContain("No hay cotización legible")
    expect(r.controles_aprobados).not.toContain("RC5")
  })

  test("moneda distinta entre cotización y solicitud → confirmación", () => {
    const r = validar(clon("sol-001", (x) => { cotizacion(x).moneda = "USD" }))
    expect(r.confirmaciones.find((c) => c.codigo === "RC5")?.detalle).toContain("La cotización está en USD y la solicitud en COP")
  })

  test("la moneda de la solicitud se compara sin distinguir mayúsculas", () => {
    expect(rc5(clon("sol-001", (x) => { x.solicitud.moneda = "cop" }))).toBe(false)
  })

  test("cotización de otro NIT → confirmación con el NIT ajeno", () => {
    const r = validar(clon("sol-001", (x) => { cotizacion(x).nit = "800444555" }))
    expect(r.confirmaciones.find((c) => c.codigo === "RC5")?.detalle).toContain("NIT 800444555")
  })

  test("cotización sin NIT legible no dispara la comparación de proveedor", () => {
    expect(rc5(clon("sol-001", (x) => { cotizacion(x).nit = null }))).toBe(false)
  })

  test("sin proveedor en el maestro no se compara el NIT de la cotización (RC1 ya bloquea)", () => {
    const p = clon("sol-001", (x) => { x.solicitud.proveedor_nit = "999999999"; cotizacion(x).nit = "123" })
    const r = validar(p)
    expect(tiene(r.confirmaciones, "RC5")).toBe(false)
    expect(tiene(r.bloqueos, "RC1")).toBe(true)
  })

  describe("vigencia de la cotización (fecha de la solicitud sol-001: 2026-08-20)", () => {
    test("vence el mismo día de la solicitud → sigue vigente", () => {
      expect(rc5(clon("sol-001", (x) => { cotizacion(x).validez_hasta = "2026-08-20" }))).toBe(false)
    })

    test("venció el día anterior → pide confirmación con la fecha y la referencia", () => {
      const r = validar(clon("sol-001", (x) => { cotizacion(x).validez_hasta = "2026-08-19" }))
      const rc = r.confirmaciones.find((c) => c.codigo === "RC5")
      expect(rc?.detalle).toContain("venció el 2026-08-19")
      expect(rc?.detalle).toContain("COT-TS-2026-0451")
      expect(rc?.detalle).toContain("(2026-08-20)")
    })

    test("sin fecha de validez no se evalúa vigencia", () => {
      expect(rc5(clon("sol-001", (x) => { cotizacion(x).validez_hasta = null }))).toBe(false)
    })

    test("la solicitud con fecha y hora usa su fecha calendario local", () => {
      const p = clon("sol-001", (x) => { x.solicitud.fecha_solicitud = "2026-08-20T23:30:00-05:00"; cotizacion(x).validez_hasta = "2026-08-20" })
      expect(rc5(p)).toBe(false)
    })

    test("sin referencia el mensaje no deja un hueco doble", () => {
      const r = validar(clon("sol-001", (x) => { cotizacion(x).validez_hasta = "2026-08-19"; cotizacion(x).referencia = null }))
      expect(r.confirmaciones[0]?.detalle).toContain("La cotización venció el")
    })
  })
})

describe("RC6 · indicador de IVA", () => {
  test("indicador informado y existente → aprueba, sin derivados de IVA", () => {
    const r = validar(clon("sol-001"))
    expect(r.controles_aprobados).toContain("RC6")
    expect(r.derivados.indicador_iva).toBeUndefined()
  })

  test("indicador inexistente en el maestro → bloquea siempre (no se confirma)", () => {
    const r = validar(clon("sol-001", (x) => { x.solicitud.indicador_iva = "C9" }))
    expect(r.apta).toBe(false)
    expect(r.bloqueos.find((b) => b.codigo === "RC6")?.detalle).toContain('"C9" no existe')
  })

  test("indicador faltante con proveedor válido → confirmación y valor derivado", () => {
    const r = validar(clon("sol-001", (x) => { delete x.solicitud.indicador_iva }))
    expect(r.apta).toBe(true)
    expect(codigos(r.confirmaciones)).toEqual(["RC6"])
    expect(r.derivados.indicador_iva?.valor).toBe("C1")
    expect(r.controles_aprobados).not.toContain("RC6")
  })

  test("indicador faltante con el default del proveedor ausente del maestro deriva nota vacía y 'sin descripción'", () => {
    const m = structuredClone(maestros)
    for (const prov of m.proveedores) if (prov.nit === "900555111") prov.indicador_iva_default = "C7"
    const r = validarPaquete(clon("sol-001", (x) => { delete x.solicitud.indicador_iva }), m)
    expect(r.derivados.indicador_iva).toEqual({ valor: "C7", fuente: "maestro.proveedores.indicador_iva_default", nota: "" })
    expect(r.confirmaciones[0]?.detalle).toContain("sin descripción")
  })

  test("indicador faltante y proveedor inválido → pide confirmación sin derivar nada", () => {
    const r = validar(clon("sol-001", (x) => { delete x.solicitud.indicador_iva; x.solicitud.proveedor_nit = "999999999" }))
    expect(r.derivados.indicador_iva).toBeUndefined()
    expect(r.confirmaciones.find((c) => c.codigo === "RC6")?.detalle).toContain("no hay proveedor válido")
  })

  test("indicador vacío ('') se trata como faltante", () => {
    const r = validar(clon("sol-001", (x) => { x.solicitud.indicador_iva = "" }))
    expect(codigos(r.confirmaciones)).toEqual(["RC6"])
  })
})

describe("RC7 · condiciones de pago", () => {
  test("informadas → aprueba y no deriva", () => {
    const r = validar(clon("sol-001"))
    expect(r.controles_aprobados).toContain("RC7")
    expect(r.derivados.condiciones_pago).toBeUndefined()
  })

  test("faltantes con proveedor válido → derivadas del proveedor, sin bloqueo ni confirmación (tipo 'derivado')", () => {
    const r = validar(clon("sol-001", (x) => { delete x.solicitud.condiciones_pago }))
    expect(r.apta).toBe(true)
    expect(tiene(r.confirmaciones, "RC7")).toBe(false)
    expect(tiene(r.bloqueos, "RC7")).toBe(false)
    expect(r.derivados.condiciones_pago).toEqual({ valor: "Z030", fuente: "maestro.proveedores.condiciones_pago_default", nota: "30 días fecha factura" })
    expect(r.controles_aprobados).toContain("RC7")
  })

  test("faltantes con otro proveedor deriva su propio default (Cloud Andina → Z000)", () => {
    const r = validar(clon("sol-004", (x) => { delete x.solicitud.condiciones_pago }))
    expect(r.derivados.condiciones_pago?.valor).toBe("Z000")
    expect(r.derivados.condiciones_pago?.nota).toBe("Pago inmediato")
  })

  test("faltantes y proveedor inexistente → no se deriva ni se aprueba", () => {
    const r = validar(clon("sol-001", (x) => { delete x.solicitud.condiciones_pago; x.solicitud.proveedor_nit = "999999999" }))
    expect(r.derivados.condiciones_pago).toBeUndefined()
    expect(r.controles_aprobados).not.toContain("RC7")
  })

  test("si la matriz convierte RC7 en 'confirmacion', la derivación se vuelve confirmación", () => {
    const matriz = structuredClone(MATRIZ)
    matriz.reglas.RC7.tipo = "confirmacion"
    const r = validarPaquete(clon("sol-001", (x) => { delete x.solicitud.condiciones_pago }), maestros, matriz)
    expect(codigos(r.confirmaciones)).toEqual(["RC7"])
  })

  test.todo("RC7 no valida las condiciones_pago de la solicitud contra el maestro: un código inexistente (p. ej. 'Z999') se aprueba")
})

describe("RC8 · OC retroactiva", () => {
  const factura = (fecha: string) => ({ numero: "FC-1", fecha, total: 11_400_000 })

  test.each([
    ["un día antes de la solicitud", "2026-08-19", true],
    ["el mismo día de la solicitud", "2026-08-20", false],
    ["un día después de la solicitud", "2026-08-21", false],
    ["un mes después", "2026-09-20", false],
  ])("factura %s (%s) → retroactiva = %p", (_t, fecha, retroactiva) => {
    const r = validar(clon("sol-001", (x) => { x.factura = factura(fecha) }))
    expect(r.retroactiva).toBe(retroactiva)
    expect(tiene(r.confirmaciones, "RC8")).toBe(retroactiva)
    expect(r.controles_aprobados.includes("RC8")).toBe(!retroactiva)
  })

  test("la factura con hora usa la fecha calendario local, sin convertir a UTC", () => {
    expect(validar(clon("sol-001", (x) => { x.factura = factura("2026-08-19T23:59:59-05:00") })).retroactiva).toBe(true)
    expect(validar(clon("sol-001", (x) => { x.factura = factura("2026-08-20T00:00:01-05:00") })).retroactiva).toBe(false)
  })

  test("sin factura → aprueba RC8 y no es retroactiva", () => {
    const r = validar(clon("sol-001"))
    expect(r.retroactiva).toBe(false)
    expect(r.controles_aprobados).toContain("RC8")
  })

  test("factura adjunta pero ilegible → pide confirmación sin marcarla retroactiva", () => {
    const r = validar(clon("sol-001", (x) => { x.faltantes.push("factura (la factura no tiene número, fecha o total legibles)") }))
    expect(r.retroactiva).toBe(false)
    expect(r.confirmaciones.find((c) => c.codigo === "RC8")?.detalle).toContain("no se pudo leer")
  })

  test("otros faltantes (cotización, aprobación) no activan RC8", () => {
    const r = validar(clon("sol-001", (x) => { x.faltantes.push("cotizacion", "aprobacion") }))
    expect(tiene(r.confirmaciones, "RC8")).toBe(false)
  })

  test("factura retroactiva legible tiene prioridad sobre el aviso de ilegible: un solo hallazgo RC8", () => {
    const r = validar(clon("sol-005", (x) => { x.faltantes.push("factura (otra)") }))
    expect(r.confirmaciones.filter((c) => c.codigo === "RC8")).toHaveLength(1)
    expect(r.confirmaciones[0]?.detalle).toContain("retroactiva")
  })
})

describe("RC9 · aprobación posterior o igual a la solicitud", () => {
  test.each([
    ["el día anterior (23:59)", "2026-08-19T23:59:00-05:00", true],
    ["el mismo día de la solicitud, a primera hora", "2026-08-20T00:00:01-05:00", false],
    ["el mismo día de la solicitud, a última hora", "2026-08-20T23:59:59-05:00", false],
    ["el día siguiente", "2026-08-21T10:02:00-05:00", false],
  ])("aprobación %s → confirmación RC9 = %p", (_t, fecha, pide) => {
    const r = validar(clon("sol-001", (x) => { aprobacion(x).fecha = fecha }))
    expect(tiene(r.confirmaciones, "RC9")).toBe(pide)
    expect(r.controles_aprobados.includes("RC9")).toBe(!pide)
  })

  test("fecha de aprobación ilegible → pide confirmación citando el texto recibido", () => {
    const r = validar(clon("sol-001", (x) => { aprobacion(x).fecha = "ayer por la tarde" }))
    expect(r.confirmaciones.find((c) => c.codigo === "RC9")?.detalle).toContain("(\"ayer por la tarde\") no es legible")
  })

  test("sin aprobación no se emite RC9 (el hallazgo es RC2)", () => {
    const r = validar(clon("sol-001", (x) => { x.aprobacion = null }))
    expect(tiene(r.confirmaciones, "RC9")).toBe(false)
    expect(r.controles_aprobados).not.toContain("RC9")
    expect(tiene(r.bloqueos, "RC2")).toBe(true)
  })
})

describe("RC10 · cantidad × valor unitario = total (± 1)", () => {
  test.each([
    ["exacto", 1000, true],
    ["diferencia de 1 (límite)", 1001, true],
    ["diferencia de -1 (límite)", 999, true],
    ["diferencia de 2", 1002, false],
    ["diferencia de -2", 998, false],
  ])("cantidad 1 × 1000 vs total (%s: %i) → aprueba = %p", (_t, total, aprueba) => {
    const r = validar(clon("sol-001", (x) => { x.solicitud.cantidad = 1; x.solicitud.valor_unitario = 1000; x.solicitud.valor_total = total }))
    expect(tiene(r.bloqueos, "RC10")).toBe(!aprueba)
    expect(r.controles_aprobados.includes("RC10")).toBe(aprueba)
  })

  test("el bloqueo explica el producto y el total", () => {
    const r = validar(clon("sol-001", (x) => { x.solicitud.valor_total += 5000 }))
    const rc10 = r.bloqueos.find((b) => b.codigo === "RC10")
    expect(rc10?.detalle).toContain("120 × 95.000 = 11.400.000")
    expect(rc10?.detalle).toContain("distinto del total 11.405.000")
  })

  test("cantidades y precios decimales dentro de la tolerancia aritmética", () => {
    const r = validar(clon("sol-001", (x) => { x.solicitud.cantidad = 2.5; x.solicitud.valor_unitario = 4000.4; x.solicitud.valor_total = 10001 }))
    expect(tiene(r.bloqueos, "RC10")).toBe(false)
  })
})

describe("acumulación y matriz parametrizable", () => {
  test("un paquete con varios defectos reporta todos los hallazgos, en orden de evaluación", () => {
    const r = validar(clon("sol-001", (x) => {
      x.solicitud.proveedor_nit = "999999999"
      x.solicitud.subarea = "Marketing"
      x.solicitud.valor_total += 10
      aprobacion(x).fecha = "2026-08-01T10:00:00-05:00"
    }))
    expect(codigos(r.bloqueos)).toEqual(["RC1", "RC4", "RC10"])
    expect(codigos(r.confirmaciones)).toContain("RC9")
    expect(r.apta).toBe(false)
  })

  test("apta es true si y solo si no hay bloqueos, con cualquier cantidad de confirmaciones", () => {
    const r = validar(clon("sol-005", (x) => {
      x.faltantes.push("cotizacion")
      x.cotizacion = null
      delete x.solicitud.indicador_iva
      aprobacion(x).fecha = "2026-08-01T10:00:00-05:00"
    }))
    expect(r.apta).toBe(true)
    expect(codigos(r.confirmaciones).sort()).toEqual(["RC5", "RC6", "RC8", "RC9"])
  })

  test("matrizComoMarkdown lista las 10 reglas y los parámetros vigentes", () => {
    const md = matrizComoMarkdown()
    for (let i = 1; i <= 10; i++) expect(md).toContain(`| RC${i} |`)
    expect(md).toContain("tolerancia de cotización 2 %")
    expect(md).toContain("texto breve SAP 40 caracteres")
    expect(md).toContain("monedas COP/USD")
  })
})

describe("defectos conocidos de las reglas (pendientes de corrección)", () => {
  test.todo("las reglas no validan la moneda permitida (parámetro monedas_permitidas): una solicitud en EUR resulta 'apta' y solo falla después, al construir la OC")
  test.todo("RC2 rechaza a un aprobador cuando el campo 'de' viene con formato 'Nombre <correo>' en vez de solo el correo")
})
