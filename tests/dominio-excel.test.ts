// Lectura de .xlsx (src/dominio/excel.ts): tamaño, archivos corruptos, tipos de celda y rutas permitidas.
// El caso feliz y los rechazos básicos de ruta ya están en mejoras.test.ts; aquí se cubren los bordes.
import { afterAll, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { isAbsolute, join, resolve } from "node:path"
import ExcelJS from "exceljs"
import { leerExcel, rutaSegura } from "../src/dominio/excel.ts"

const base = await mkdtemp(join(tmpdir(), "reto03-excel-"))
await mkdir(join(base, "out"), { recursive: true })
await mkdir(join(base, "fixtures"), { recursive: true })
await mkdir(join(base, "otra"), { recursive: true })
afterAll(() => rm(base, { recursive: true, force: true }))

/** Escribe un libro en `ruta` (relativa a `base`) y devuelve esa misma ruta relativa. */
async function escribirLibro(ruta: string, llenar: (libro: ExcelJS.Workbook) => void): Promise<string> {
  const libro = new ExcelJS.Workbook()
  llenar(libro)
  await libro.xlsx.writeFile(join(base, ruta))
  return ruta
}

describe("leerExcel · archivo", () => {
  test("rechaza un archivo de más de 5 MB antes de intentar leerlo", async () => {
    await writeFile(join(base, "out", "grande.xlsx"), Buffer.alloc(5 * 1024 * 1024 + 1))
    await expect(leerExcel(base, "out/grande.xlsx")).rejects.toThrow("el archivo supera 5 MB")
  })

  test("un archivo de exactamente 5 MB no se rechaza por tamaño (falla después por no ser Excel)", async () => {
    await writeFile(join(base, "out", "limite.xlsx"), Buffer.alloc(5 * 1024 * 1024))
    await expect(leerExcel(base, "out/limite.xlsx")).rejects.toThrow("no es un Excel válido")
  })

  test("bytes basura con extensión .xlsx → 'no es un Excel válido' con la ruta en el mensaje", async () => {
    await writeFile(join(base, "out", "basura.xlsx"), Buffer.from("esto no es un zip ni un libro de Excel"))
    await expect(leerExcel(base, "out/basura.xlsx")).rejects.toThrow("el archivo out/basura.xlsx no es un Excel válido")
  })

  test("un archivo vacío (0 bytes) tampoco es un Excel válido", async () => {
    await writeFile(join(base, "out", "vacio.xlsx"), "")
    await expect(leerExcel(base, "out/vacio.xlsx")).rejects.toThrow("no es un Excel válido")
  })

  test("un archivo inexistente da 'no existe el archivo'", async () => {
    await expect(leerExcel(base, "out/fantasma.xlsx")).rejects.toThrow("no existe el archivo out/fantasma.xlsx")
  })
})

describe("leerExcel · estructura del libro", () => {
  test("hoja sin ninguna celda → 'la primera fila del Excel no tiene encabezados'", async () => {
    const ruta = await escribirLibro("out/hoja-vacia.xlsx", (l) => void l.addWorksheet("Vacía"))
    await expect(leerExcel(base, ruta)).rejects.toThrow("la primera fila del Excel no tiene encabezados")
  })

  test("datos desde la fila 2 pero fila 1 vacía → sin encabezados", async () => {
    const ruta = await escribirLibro("out/sin-encabezados.xlsx", (l) => {
      const h = l.addWorksheet("Datos")
      h.getCell("A2").value = "x"
      h.getCell("B2").value = 1
    })
    await expect(leerExcel(base, ruta)).rejects.toThrow("no tiene encabezados")
  })

  test("solo encabezados, sin filas de datos → filas vacías pero encabezados presentes", async () => {
    const ruta = await escribirLibro("out/solo-encabezados.xlsx", (l) => void l.addWorksheet("Hoja1").addRow(["a", "b"]))
    const r = await leerExcel(base, ruta)
    expect(r.hoja).toBe("Hoja1")
    expect(r.encabezados).toEqual(["a", "b"])
    expect(r.filas).toEqual([])
  })

  test("lee solo la primera hoja y devuelve su nombre", async () => {
    const ruta = await escribirLibro("out/dos-hojas.xlsx", (l) => {
      const h1 = l.addWorksheet("Primera")
      h1.addRow(["campo"])
      h1.addRow(["uno"])
      const h2 = l.addWorksheet("Segunda")
      h2.addRow(["campo"])
      h2.addRow(["dos"])
    })
    const r = await leerExcel(base, ruta)
    expect(r.hoja).toBe("Primera")
    expect(r.filas).toEqual([{ campo: "uno" }])
  })

  test("omite las filas totalmente vacías y las de solo cadenas vacías, conservando el orden", async () => {
    const ruta = await escribirLibro("out/filas-vacias.xlsx", (l) => {
      const h = l.addWorksheet("Datos")
      h.addRow(["id", "nombre"])
      h.addRow([1, "Ana"])
      h.addRow([null, null])
      h.addRow(["", ""])
      h.addRow([3, "Luis"])
    })
    const r = await leerExcel(base, ruta)
    expect(r.filas).toEqual([
      { id: 1, nombre: "Ana" },
      { id: 3, nombre: "Luis" },
    ])
  })

  test("una fila con 0 o false cuenta como dato (no se descarta)", async () => {
    const ruta = await escribirLibro("out/ceros.xlsx", (l) => {
      const h = l.addWorksheet("Datos")
      h.addRow(["cantidad", "activo"])
      h.addRow([0, false])
    })
    const r = await leerExcel(base, ruta)
    expect(r.filas).toEqual([{ cantidad: 0, activo: false }])
  })

  test("celdas faltantes dentro de una fila válida quedan en null", async () => {
    const ruta = await escribirLibro("out/huecos.xlsx", (l) => {
      const h = l.addWorksheet("Datos")
      h.addRow(["a", "b", "c"])
      h.getCell("A2").value = "x"
      h.getCell("C2").value = "z"
    })
    const r = await leerExcel(base, ruta)
    expect(r.filas).toEqual([{ a: "x", b: null, c: "z" }])
  })

  test("los encabezados se recortan (trim) y un encabezado numérico se convierte a texto", async () => {
    const ruta = await escribirLibro("out/encabezados.xlsx", (l) => {
      const h = l.addWorksheet("Datos")
      h.addRow(["  nombre  ", 2026])
      h.addRow(["Ana", "ok"])
    })
    const r = await leerExcel(base, ruta)
    expect(r.encabezados).toEqual(["nombre", "2026"])
    expect(r.filas).toEqual([{ nombre: "Ana", "2026": "ok" }])
  })

  test("un encabezado con hueco (columna B vacía) ignora esa columna sin desalinear las demás", async () => {
    const ruta = await escribirLibro("out/hueco-encabezado.xlsx", (l) => {
      const h = l.addWorksheet("Datos")
      h.getCell("A1").value = "a"
      h.getCell("C1").value = "c"
      h.getCell("A2").value = 1
      h.getCell("B2").value = "ignorada"
      h.getCell("C2").value = 3
    })
    const r = await leerExcel(base, ruta)
    expect(r.encabezados).toEqual(["a", "c"])
    expect(r.filas).toEqual([{ a: 1, c: 3 }])
  })
})

describe("leerExcel · tipos de celda", () => {
  test("texto enriquecido (richText) se concatena en un solo texto", async () => {
    const ruta = await escribirLibro("out/richtext.xlsx", (l) => {
      const h = l.addWorksheet("Datos")
      h.addRow(["descripcion"])
      h.getCell("A2").value = { richText: [{ text: "Licencias ", font: { bold: true } }, { text: "antivirus" }] }
    })
    const r = await leerExcel(base, ruta)
    expect(r.filas).toEqual([{ descripcion: "Licencias antivirus" }])
  })

  test("un encabezado con texto enriquecido también se resuelve a texto", async () => {
    const ruta = await escribirLibro("out/encabezado-richtext.xlsx", (l) => {
      const h = l.addWorksheet("Datos")
      h.getCell("A1").value = { richText: [{ text: "valor_" }, { text: "total" }] }
      h.getCell("A2").value = 10
    })
    const r = await leerExcel(base, ruta)
    expect(r.encabezados).toEqual(["valor_total"])
    expect(r.filas).toEqual([{ valor_total: 10 }])
  })

  test("un hipervínculo devuelve su texto visible, no la URL", async () => {
    const ruta = await escribirLibro("out/hipervinculo.xlsx", (l) => {
      const h = l.addWorksheet("Datos")
      h.addRow(["enlace"])
      h.getCell("A2").value = { text: "Ver cotización", hyperlink: "https://ejemplo.com/cotizacion" }
    })
    const r = await leerExcel(base, ruta)
    expect(r.filas).toEqual([{ enlace: "Ver cotización" }])
  })

  test("booleanos se conservan como boolean", async () => {
    const ruta = await escribirLibro("out/booleanos.xlsx", (l) => {
      const h = l.addWorksheet("Datos")
      h.addRow(["aprobado", "urgente"])
      h.addRow([true, false])
    })
    const r = await leerExcel(base, ruta)
    expect(r.filas).toEqual([{ aprobado: true, urgente: false }])
  })

  test("las fechas se devuelven como AAAA-MM-DD en UTC", async () => {
    const ruta = await escribirLibro("out/fechas.xlsx", (l) => {
      const h = l.addWorksheet("Datos")
      h.addRow(["fecha"])
      h.addRow([new Date("2026-08-20T00:00:00Z")])
      h.addRow([new Date("2026-12-31T23:59:59Z")])
    })
    const r = await leerExcel(base, ruta)
    expect(r.filas).toEqual([{ fecha: "2026-08-20" }, { fecha: "2026-12-31" }])
  })

  test("una fórmula con resultado en caché devuelve el resultado (número, texto y booleano)", async () => {
    const ruta = await escribirLibro("out/formulas.xlsx", (l) => {
      const h = l.addWorksheet("Datos")
      h.addRow(["num", "txt", "bool"])
      h.getCell("A2").value = { formula: "B1*2", result: 42 }
      h.getCell("B2").value = { formula: 'CONCATENATE("a","b")', result: "ab" }
      h.getCell("C2").value = { formula: "1=1", result: true }
    })
    const r = await leerExcel(base, ruta)
    expect(r.filas).toEqual([{ num: 42, txt: "ab", bool: true }])
  })

  test("una fórmula cuyo resultado es una fecha se devuelve como AAAA-MM-DD", async () => {
    const ruta = await escribirLibro("out/formula-fecha.xlsx", (l) => {
      const h = l.addWorksheet("Datos")
      h.addRow(["fecha"])
      h.getCell("A2").value = { formula: "TODAY()", result: new Date("2026-03-01T00:00:00Z") }
    })
    const r = await leerExcel(base, ruta)
    expect(r.filas).toEqual([{ fecha: "2026-03-01" }])
  })

  test("un error de Excel (#DIV/0!) se devuelve como null", async () => {
    const ruta = await escribirLibro("out/error-celda.xlsx", (l) => {
      const h = l.addWorksheet("Datos")
      h.addRow(["a", "b"])
      h.getCell("A2").value = { error: "#DIV/0!" }
      h.getCell("B2").value = "ok"
    })
    const r = await leerExcel(base, ruta)
    expect(r.filas).toEqual([{ a: null, b: "ok" }])
  })

  test("números almacenados como texto NO se convierten: siguen siendo string", async () => {
    const ruta = await escribirLibro("out/numeros-texto.xlsx", (l) => {
      const h = l.addWorksheet("Datos")
      h.addRow(["cantidad", "valor"])
      h.addRow(["120", "95000.50"])
      h.addRow([120, 95000.5])
    })
    const r = await leerExcel(base, ruta)
    expect(r.filas).toEqual([
      { cantidad: "120", valor: "95000.50" },
      { cantidad: 120, valor: 95000.5 },
    ])
  })

  test("textos con tildes, ñ y emoji sobreviven al viaje de ida y vuelta", async () => {
    const ruta = await escribirLibro("out/unicode.xlsx", (l) => {
      const h = l.addWorksheet("Datos")
      h.addRow(["descripcion"])
      h.addRow(["Compra de añejos · niño — ✅"])
    })
    const r = await leerExcel(base, ruta)
    expect(r.filas).toEqual([{ descripcion: "Compra de añejos · niño — ✅" }])
  })
})

describe("leerExcel · defectos conocidos", () => {
  test.todo("una fórmula sin valor en caché debería devolver null (hoy devuelve '[object Object]')")
  test.todo("encabezados duplicados deberían detectarse o desambiguarse (hoy la última columna pisa en silencio a la primera)")
})

describe("rutaSegura", () => {
  test("acepta rutas dentro de fixtures/ y out/ y devuelve la ruta absoluta", () => {
    for (const carpeta of ["fixtures", "out"]) {
      const r = rutaSegura(base, `${carpeta}/sub/archivo.xlsx`)
      expect(isAbsolute(r)).toBe(true)
      expect(r).toBe(resolve(base, carpeta, "sub", "archivo.xlsx"))
    }
  })

  test("la extensión se valida sin distinguir mayúsculas (.XLSX, .Xlsx)", () => {
    expect(() => rutaSegura(base, "out/Solicitud.XLSX")).not.toThrow()
    expect(() => rutaSegura(base, "fixtures/solicitud.Xlsx")).not.toThrow()
  })

  test("una carpeta no permitida se rechaza aunque el archivo sea .xlsx", () => {
    expect(() => rutaSegura(base, "otra/solicitud.xlsx")).toThrow("ruta no permitida")
    expect(() => rutaSegura(base, "src/solicitud.xlsx")).toThrow("ruta no permitida")
    expect(() => rutaSegura(base, "solicitud.xlsx")).toThrow("ruta no permitida")
  })

  test("un nombre que solo empieza igual que una carpeta permitida no cuenta (outx/, fixtures2/)", () => {
    expect(() => rutaSegura(base, "outx/a.xlsx")).toThrow("ruta no permitida")
    expect(() => rutaSegura(base, "fixtures2/a.xlsx")).toThrow("ruta no permitida")
  })

  test("rutas con '..' que escapan del proyecto o saltan a otra carpeta se rechazan", () => {
    expect(() => rutaSegura(base, "../fuera.xlsx")).toThrow("ruta no permitida")
    expect(() => rutaSegura(base, "out/../../fuera.xlsx")).toThrow("ruta no permitida")
    expect(() => rutaSegura(base, "out/../otra/a.xlsx")).toThrow("ruta no permitida")
    expect(() => rutaSegura(base, "fixtures/..\\..\\fuera.xlsx")).toThrow()
  })

  test("un '..' que se queda dentro de la carpeta permitida es válido", () => {
    expect(rutaSegura(base, "out/a/../b.xlsx")).toBe(resolve(base, "out", "b.xlsx"))
  })

  test("rutas absolutas se rechazan, incluso si apuntan dentro de out/", () => {
    expect(() => rutaSegura(base, join(base, "out", "a.xlsx"))).toThrow("ruta no permitida")
    expect(() => rutaSegura(base, resolve("/etc/passwd.xlsx"))).toThrow("ruta no permitida")
  })

  test("extensión distinta de .xlsx → 'solo se leen archivos .xlsx'", () => {
    expect(() => rutaSegura(base, "out/datos.xls")).toThrow("solo se leen archivos .xlsx")
    expect(() => rutaSegura(base, "out/datos.csv")).toThrow("solo se leen archivos .xlsx")
    expect(() => rutaSegura(base, "out/datos.xlsx.txt")).toThrow("solo se leen archivos .xlsx")
    expect(() => rutaSegura(base, "out/xlsx")).toThrow("solo se leen archivos .xlsx")
  })

  test("la carpeta se valida antes que la extensión", () => {
    expect(() => rutaSegura(base, "otra/datos.csv")).toThrow("ruta no permitida")
  })
})
