// Evidencia de aprobación (src/dominio/evidencia.ts): contenido canónico, huella sha256 y PDF.
import { afterAll, describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PDFDocument } from "pdf-lib"
import { contenidoEvidencia, generarEvidencia, sha256 } from "../src/dominio/evidencia.ts"
import type { AprobacionCruda } from "../src/dominio/fuentes.ts"

const base = await mkdtemp(join(tmpdir(), "reto03-evidencia-"))
afterAll(() => rm(base, { recursive: true, force: true }))

const correo: AprobacionCruda = {
  de: "lider@empresa.com",
  para: "compras@empresa.com",
  cc: ["gerencia@empresa.com", "finanzas@empresa.com"],
  fecha: "2026-08-21",
  asunto: "Aprobación SOL-2026-001",
  cuerpo: "Aprobado por $11.400.000.",
}

async function paginas(ruta: string): Promise<number> {
  const pdf = await PDFDocument.load(await readFile(ruta))
  return pdf.getPageCount()
}

describe("contenidoEvidencia", () => {
  test("arma el contenido canónico línea por línea", () => {
    expect(contenidoEvidencia("SOL-2026-001", correo)).toBe(
      [
        "EVIDENCIA DE APROBACIÓN · SOL-2026-001",
        "De: lider@empresa.com",
        "Para: compras@empresa.com",
        "CC: gerencia@empresa.com, finanzas@empresa.com",
        "Fecha: 2026-08-21",
        "Asunto: Aprobación SOL-2026-001",
        "",
        "Aprobado por $11.400.000.",
        "",
      ].join("\n"),
    )
  })

  test("sin cc la línea 'CC:' queda presente y vacía", () => {
    const { cc: _cc, ...sinCc } = correo
    const contenido = contenidoEvidencia("SOL-1", sinCc)
    expect(contenido.split("\n")[3]).toBe("CC: ")
    expect(contenidoEvidencia("SOL-1", { ...correo, cc: [] })).toBe(contenido)
  })

  test("es determinista: mismos datos, mismo contenido", () => {
    expect(contenidoEvidencia("SOL-1", correo)).toBe(contenidoEvidencia("SOL-1", { ...correo }))
  })

  test("cambiar cualquier campo cambia el contenido y por tanto el hash", () => {
    const original = sha256(contenidoEvidencia("SOL-1", correo))
    for (const cambio of [{ de: "otro@empresa.com" }, { para: "x@y.com" }, { fecha: "2026-08-22" }, { asunto: "otro" }, { cuerpo: "Aprobado por $1." }, { cc: ["z@y.com"] }]) {
      expect(sha256(contenidoEvidencia("SOL-1", { ...correo, ...cambio }))).not.toBe(original)
    }
    expect(sha256(contenidoEvidencia("SOL-2", correo))).not.toBe(original)
  })
})

describe("sha256", () => {
  test("coincide con el hash de node:crypto en hex minúscula de 64 caracteres", () => {
    expect(sha256("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
    expect(sha256("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855")
    expect(sha256("Aprobación · ñ")).toBe(createHash("sha256").update("Aprobación · ñ", "utf8").digest("hex"))
    expect(sha256("x")).toMatch(/^[0-9a-f]{64}$/)
  })
})

describe("generarEvidencia · archivos", () => {
  test("devuelve rutas relativas y el hash coincide con el contenido y con la línea 'sha256:' del .txt", async () => {
    const e = await generarEvidencia(base, "sol-a", "SOL-2026-001", correo)
    const contenido = contenidoEvidencia("SOL-2026-001", correo)
    expect(e.ruta_txt).toBe(join("out", "sol-a", "aprobacion.txt"))
    expect(e.ruta_pdf).toBe(join("out", "sol-a", "aprobacion.pdf"))
    expect(e.sha256).toBe(sha256(contenido))

    const txt = await readFile(join(base, e.ruta_txt), "utf8")
    expect(txt).toBe(`${contenido}---\nsha256: ${e.sha256}\n`)
    const linea = txt.split("\n").find((l) => l.startsWith("sha256:"))
    expect(linea).toBe(`sha256: ${e.sha256}`)
  })

  test("recalcular el hash sobre el .txt sin el pie reproduce el sha256 declarado (auditable)", async () => {
    const e = await generarEvidencia(base, "sol-b", "SOL-2026-002", correo)
    const txt = await readFile(join(base, e.ruta_txt), "utf8")
    const [contenido, pie] = txt.split("---\nsha256: ")
    expect(pie?.trim()).toBe(e.sha256)
    expect(sha256(contenido as string)).toBe(e.sha256)
  })

  test("crea la carpeta out/<caso>/ aunque no exista", async () => {
    await generarEvidencia(base, "caso-nuevo", "SOL-9", correo)
    expect((await readdir(join(base, "out", "caso-nuevo"))).sort()).toEqual(["aprobacion.pdf", "aprobacion.txt"])
  })

  test("correo sin cc se genera sin error", async () => {
    const { cc: _cc, ...sinCc } = correo
    const e = await generarEvidencia(base, "sin-cc", "SOL-3", sinCc)
    expect(e.sha256).toBe(sha256(contenidoEvidencia("SOL-3", sinCc)))
    expect(await paginas(join(base, e.ruta_pdf))).toBe(1)
    expect(await readFile(join(base, e.ruta_txt), "utf8")).toContain("CC: \n")
  })

  test("generar dos veces el mismo caso da el mismo sha256 y deja un único par de archivos", async () => {
    const primera = await generarEvidencia(base, "repetido", "SOL-4", correo)
    const segunda = await generarEvidencia(base, "repetido", "SOL-4", correo)
    expect(segunda.sha256).toBe(primera.sha256)
    expect(segunda.ruta_txt).toBe(primera.ruta_txt)
    // Sin temporales huérfanos (*.tmp) ni copias: exactamente el .txt y el .pdf.
    expect((await readdir(join(base, "out", "repetido"))).sort()).toEqual(["aprobacion.pdf", "aprobacion.txt"])
    expect(await readFile(join(base, segunda.ruta_txt), "utf8")).toBe(await readFile(join(base, primera.ruta_txt), "utf8"))
  })

  test("regenerar con un correo distinto sobrescribe la evidencia con el nuevo hash", async () => {
    const a = await generarEvidencia(base, "cambia", "SOL-5", correo)
    const b = await generarEvidencia(base, "cambia", "SOL-5", { ...correo, cuerpo: "Aprobado por $2." })
    expect(b.sha256).not.toBe(a.sha256)
    expect(await readFile(join(base, b.ruta_txt), "utf8")).toContain(`sha256: ${b.sha256}`)
    expect(await readdir(join(base, "out", "cambia"))).toHaveLength(2)
  })

  test("generaciones simultáneas del mismo caso terminan con archivos íntegros y un solo par", async () => {
    const resultados = await Promise.all(Array.from({ length: 6 }, () => generarEvidencia(base, "simultaneo", "SOL-6", correo)))
    expect(new Set(resultados.map((r) => r.sha256)).size).toBe(1)
    expect((await readdir(join(base, "out", "simultaneo"))).sort()).toEqual(["aprobacion.pdf", "aprobacion.txt"])
    expect(await paginas(join(base, "out", "simultaneo", "aprobacion.pdf"))).toBe(1)
  })
})

describe("generarEvidencia · PDF", () => {
  test("el PDF se abre con pdf-lib, tiene 1 página A4 y metadatos", async () => {
    const e = await generarEvidencia(base, "pdf-corto", "SOL-7", correo)
    const bytes = await readFile(join(base, e.ruta_pdf))
    expect(new TextDecoder().decode(bytes.subarray(0, 5))).toBe("%PDF-")
    const pdf = await PDFDocument.load(bytes)
    expect(pdf.getPageCount()).toBe(1)
    expect(pdf.getPage(0).getSize()).toEqual({ width: 595, height: 842 })
    expect(pdf.getTitle()).toBe("Evidencia de aprobación")
    expect(pdf.getCreator()).toBe("Agente Órdenes de Compra")
  })

  test("un correo largo (200 líneas) continúa en páginas nuevas", async () => {
    const cuerpo = Array.from({ length: 200 }, (_, i) => `Línea ${i + 1} del correo de aprobación`).join("\n")
    const e = await generarEvidencia(base, "pdf-largo", "SOL-8", { ...correo, cuerpo })
    expect(await paginas(join(base, e.ruta_pdf))).toBeGreaterThan(1)
    // 200 líneas + encabezado a 15 pt por línea sobre ~740 pt útiles → entre 4 y 6 páginas.
    expect(await paginas(join(base, e.ruta_pdf))).toBeLessThanOrEqual(6)
  })

  test("una sola línea muy larga se ajusta (word-wrap) y no rompe la generación", async () => {
    const cuerpo = "palabra ".repeat(800)
    const e = await generarEvidencia(base, "pdf-ajuste", "SOL-10", { ...correo, cuerpo })
    expect(await paginas(join(base, e.ruta_pdf))).toBeGreaterThan(1)
  })

  test("una palabra sin espacios más larga que el ancho (URL/hash) no se pierde ni rompe", async () => {
    const e = await generarEvidencia(base, "pdf-sin-espacios", "SOL-11", { ...correo, cuerpo: "x".repeat(400) })
    expect(await paginas(join(base, e.ruta_pdf))).toBe(1)
  })

  test("caracteres fuera de WinAnsi (emoji, ñ, tildes, comillas tipográficas, guiones, CJK) no rompen la generación", async () => {
    const cuerpo = "Señor López: «aprobado» ✅🙂 — “comillas” ‘simples’ … € 日本語 ·"
    const e = await generarEvidencia(base, "pdf-unicode", "SOL-12", { ...correo, asunto: "Aprobación ñandú 🚀", cuerpo })
    expect(await paginas(join(base, e.ruta_pdf))).toBe(1)
    // El .txt conserva el texto original íntegro (solo el PDF se degrada a WinAnsi).
    const txt = await readFile(join(base, e.ruta_txt), "utf8")
    expect(txt).toContain(cuerpo)
    expect(txt).toContain("Aprobación ñandú 🚀")
    expect(e.sha256).toBe(sha256(contenidoEvidencia("SOL-12", { ...correo, asunto: "Aprobación ñandú 🚀", cuerpo })))
  })

  test("cuerpo vacío genera un PDF válido de 1 página", async () => {
    const e = await generarEvidencia(base, "pdf-vacio", "SOL-13", { ...correo, cuerpo: "" })
    expect(await paginas(join(base, e.ruta_pdf))).toBe(1)
  })

  test("un cuerpo con CRLF se genera, y el hash se calcula sobre el contenido tal cual (con \\r)", async () => {
    const cuerpo = "Línea uno\r\nLínea dos\r\nAprobado por $11.400.000."
    const e = await generarEvidencia(base, "pdf-crlf", "SOL-14", { ...correo, cuerpo })
    expect(await paginas(join(base, e.ruta_pdf))).toBe(1)
    expect(e.sha256).toBe(sha256(contenidoEvidencia("SOL-14", { ...correo, cuerpo })))
    expect(await readFile(join(base, e.ruta_txt), "utf8")).toContain("Línea uno\r\nLínea dos")
  })

  test.todo("un correo con CRLF no debería dibujar un '?' al final de cada línea en el PDF (el '\\r' cae fuera de WinAnsi y se reemplaza por '?')")
})
