// Robustez del estado en disco y de los candados: escritura atómica, carga que falla seguro (no "vacío"),
// tope diario que falla cerrado, mapa de candados sin fugas y lectura conservadora de la confirmación.
import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { casosConfirmados } from "../src/agent/ciclo.ts"
import { ConsumoDiario } from "../src/agent/consumo.ts"
import { AlmacenSesiones, ErrorAlmacenamiento, type Sesion } from "../src/agent/sesiones.ts"
import { clavesActivas, claveArchivo, enSeriePorClave, escribirAtomico, escribirEnSerie, esNoExiste } from "../src/concurrencia.ts"

let dir = ""
const dirs: string[] = []
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "reto03-robustez-"))
  dirs.push(dir)
})
afterAll(() => Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true }))))

const esperar = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
const archivos = (carpeta: string) => readdir(carpeta)
const DIA = () => "2026-12-19"

describe("escritura atómica", () => {
  test("escribe el contenido, reemplaza el anterior y no deja temporales", async () => {
    const ruta = join(dir, "estado.json")
    await escribirAtomico(ruta, "uno")
    await escribirAtomico(ruta, "dos")
    expect(await readFile(ruta, "utf8")).toBe("dos")
    expect(await archivos(dir)).toEqual(["estado.json"])
  })

  test("si la escritura falla antes del rename, el destino conserva íntegro su contenido anterior (no queda truncado)", async () => {
    const ruta = join(dir, "estado.json")
    await escribirAtomico(ruta, '{"valido":true}')
    // Ocupamos el nombre del temporal con un directorio: la escritura del temporal falla a mitad de camino.
    await mkdir(`${ruta}.${process.pid}.tmp`)
    await expect(escribirAtomico(ruta, '{"nuevo":')).rejects.toThrow()
    expect(await readFile(ruta, "utf8")).toBe('{"valido":true}')
  })

  test("lectores concurrentes (archivo pequeño) nunca ven contenido vacío ni mezclado mientras se reescribe", async () => {
    const ruta = join(dir, "pequeno.json")
    const A = JSON.stringify({ v: "A".repeat(2000) })
    const B = JSON.stringify({ v: "B".repeat(2000) })
    await escribirAtomico(ruta, A)
    let escribiendo = true
    const escritor = (async () => {
      for (let i = 0; i < 25; i++) await escribirEnSerie(ruta, i % 2 === 0 ? B : A)
      escribiendo = false
    })()
    let lecturas = 0
    const lector = (async () => {
      while (escribiendo) {
        const texto = await readFile(ruta, "utf8").catch(() => null) // en Windows un rename puede rechazar una apertura puntual
        if (texto === null) continue
        lecturas++
        expect(texto === A || texto === B).toBe(true)
      }
    })()
    await Promise.all([escritor, lector])
    expect(lecturas).toBeGreaterThan(0)
    expect(await archivos(dir)).toEqual(["pequeno.json"])
  })

  test("30 escrituras simultáneas del mismo archivo: queda la última pedida y ningún temporal", async () => {
    const ruta = join(dir, "orden.txt")
    await Promise.all(Array.from({ length: 30 }, (_, i) => escribirEnSerie(ruta, `valor-${i}`)))
    expect(await readFile(ruta, "utf8")).toBe("valor-29")
    expect(await archivos(dir)).toEqual(["orden.txt"])
  })

  test("si el destino no se puede reemplazar, falla y limpia su temporal", async () => {
    const destino = join(dir, "es-un-directorio")
    await mkdir(join(destino, "dentro"), { recursive: true })
    await expect(escribirAtomico(destino, "x")).rejects.toThrow()
    expect(await archivos(dir)).toEqual(["es-un-directorio"])
  })

  test("esNoExiste distingue ENOENT de cualquier otro fallo", async () => {
    const e1 = await readFile(join(dir, "no-existe"), "utf8").catch((e: unknown) => e)
    const e2 = await readFile(dir, "utf8").catch((e: unknown) => e) // un directorio: EISDIR
    expect(esNoExiste(e1)).toBe(true)
    expect(esNoExiste(e2)).toBe(false)
    expect(esNoExiste(null)).toBe(false)
    expect(esNoExiste(new Error("x"))).toBe(false)
  })
})

describe("enSeriePorClave", () => {
  test("una tarea que lanza de forma SÍNCRONA rechaza solo a quien la pidió y no rompe la cola", async () => {
    const orden: string[] = []
    const mala = enSeriePorClave("k-sync", (): Promise<void> => { orden.push("mala"); throw new Error("síncrona") })
    const buena = enSeriePorClave("k-sync", async () => { orden.push("buena"); return 7 })
    await expect(mala).rejects.toThrow("síncrona")
    expect(await buena).toBe(7)
    expect(orden).toEqual(["mala", "buena"])
  })

  test("el mapa de candados no crece: vuelve a 0 claves cuando todo termina (también tras errores)", async () => {
    const antes = clavesActivas()
    const tareas = Array.from({ length: 200 }, (_, i) => enSeriePorClave(`fuga-${i % 20}`, async () => { if (i % 7 === 0) throw new Error("x") }).catch(() => undefined))
    await Promise.all(tareas)
    await esperar(5)
    expect(clavesActivas()).toBe(antes)
  })

  test("la misma ruta escrita con rutas equivalentes comparte candado", () => {
    expect(claveArchivo(join(dir, "a", "..", "x.json"))).toBe(claveArchivo(join(dir, "x.json")))
  })
})

describe("tope diario: persistencia y cierre seguro", () => {
  let aviso: ReturnType<typeof spyOn> | null = null
  afterEach(() => aviso?.mockRestore())
  const silenciar = () => { aviso = spyOn(console, "warn").mockImplementation(() => undefined) }
  const archivo = () => join(dir, "out", "consumo-diario.json")
  const escribir = async (contenido: string) => {
    await mkdir(join(dir, "out"), { recursive: true })
    await writeFile(archivo(), contenido, "utf8")
  }

  test("sin archivo (primer arranque) empieza en cero", () => {
    expect(new ConsumoDiario(dir, 1000, DIA).tokens).toBe(0)
  })

  test.each([
    ["JSON truncado por un corte", '{"dia":"2026-12-19","tok'],
    ["archivo vacío", ""],
    ["JSON sin los campos esperados", "{}"],
    ["tokens que no es número", '{"dia":"2026-12-19","tokens":"mucho"}'],
    ["JSON que no es un objeto", "null"],
  ])("%s → falla CERRADO: el tope se considera agotado en vez de reiniciarse a 0", async (_n, contenido) => {
    silenciar()
    await escribir(contenido)
    const c = new ConsumoDiario(dir, 1000, DIA)
    expect(c.alcanzado()).toBe(true)
    expect(aviso).toHaveBeenCalled()
  })

  test("un archivo ilegible por E/S (es un directorio) también falla cerrado", async () => {
    silenciar()
    await mkdir(archivo(), { recursive: true })
    expect(new ConsumoDiario(dir, 1000, DIA).alcanzado()).toBe(true)
  })

  test("el cierre seguro se levanta solo al cambiar el día, y el archivo dañado se reemplaza por uno válido", async () => {
    silenciar()
    await escribir("{roto")
    let dia = "2026-12-19"
    const c = new ConsumoDiario(dir, 1000, () => dia)
    expect(c.alcanzado()).toBe(true)
    dia = "2026-12-20"
    expect(c.alcanzado()).toBe(false)
    await c.sumar(40)
    expect(JSON.parse(await readFile(archivo(), "utf8"))).toEqual({ dia: "2026-12-20", tokens: 40 })
    expect(new ConsumoDiario(dir, 1000, () => dia).tokens).toBe(40)
  })

  test("el archivo válido de otro día no bloquea: se descarta al leer", async () => {
    await escribir('{"dia":"2026-12-18","tokens":999999}')
    expect(new ConsumoDiario(dir, 1000, DIA).alcanzado()).toBe(false)
  })

  test("reinicio a mitad de jornada: el nuevo proceso continúa desde lo gastado", async () => {
    const a = new ConsumoDiario(dir, 1000, DIA)
    await Promise.all([a.sumar(300), a.sumar(300), a.sumar(300)])
    const b = new ConsumoDiario(dir, 1000, DIA) // "reinicio"
    expect(b.tokens).toBe(900)
    await b.sumar(200)
    expect(b.alcanzado()).toBe(true)
    expect(new ConsumoDiario(dir, 1000, DIA).alcanzado()).toBe(true)
  })

  test("cambio de día con escrituras en vuelo: el contador del día nuevo empieza en 0 y lo persistido es coherente", async () => {
    let dia = "2026-12-19"
    const c = new ConsumoDiario(dir, 1000, () => dia)
    const antes = c.sumar(500)
    dia = "2026-12-20"
    const despues = c.sumar(30)
    await Promise.all([antes, despues])
    expect(c.tokens).toBe(30)
    expect(JSON.parse(await readFile(archivo(), "utf8"))).toEqual({ dia: "2026-12-20", tokens: 30 })
  })
})

describe("sesiones: carga que falla seguro y persistencia atómica", () => {
  const ruta = (id: string) => join(dir, "out", "sesiones", `${id}.json`)
  const sembrar = async (id: string, contenido: string) => {
    await mkdir(join(dir, "out", "sesiones"), { recursive: true })
    await writeFile(ruta(id), contenido, "utf8")
  }

  test("sin archivo → sesión nueva (ENOENT es el único caso de 'nueva')", async () => {
    const s = await new AlmacenSesiones(dir).obtener("sesion-nueva-1")
    expect(s).toMatchObject({ id: "sesion-nueva-1", mensajes: [], historial: [], pendientes: [], tokens: 0, ocupada: false })
  })

  test.each([
    ["JSON truncado", '{"id":"sesion-mala","mensajes":[{"rol":'],
    ["archivo vacío", ""],
    ["JSON que no es una sesión", "{}"],
    ["null", "null"],
    ["un arreglo", "[]"],
  ])("%s → ErrorAlmacenamiento y el archivo NO se sobrescribe", async (_n, contenido) => {
    await sembrar("sesion-mala", contenido)
    const almacen = new AlmacenSesiones(dir)
    await expect(almacen.obtener("sesion-mala")).rejects.toBeInstanceOf(ErrorAlmacenamiento)
    await expect(almacen.existe("sesion-mala")).rejects.toBeInstanceOf(ErrorAlmacenamiento)
    expect(await readFile(ruta("sesion-mala"), "utf8")).toBe(contenido)
    expect(almacen.enMemoria).toBe(0) // no quedó una sesión vacía "fantasma" en memoria
  })

  test("un archivo ilegible por E/S (es un directorio) lanza ErrorAlmacenamiento, no crea una sesión vacía", async () => {
    await mkdir(ruta("sesion-dir"), { recursive: true })
    await expect(new AlmacenSesiones(dir).obtener("sesion-dir")).rejects.toBeInstanceOf(ErrorAlmacenamiento)
  })

  test("guardar es atómico: sin temporales y recargable tras un 'reinicio'", async () => {
    const almacen = new AlmacenSesiones(dir)
    const s = await almacen.obtener("sesion-ok-12")
    s.tokens = 99
    s.pendientes = ["sol-004"]
    await almacen.guardar(s)
    expect(await archivos(join(dir, "out", "sesiones"))).toEqual(["sesion-ok-12.json"])
    const reiniciado = await new AlmacenSesiones(dir).obtener("sesion-ok-12")
    expect(reiniciado).toMatchObject({ tokens: 99, pendientes: ["sol-004"], ocupada: false })
  })

  test("una carga fallida no envenena al almacén: tras corregir el archivo, la sesión carga", async () => {
    await sembrar("sesion-reparada", "{roto")
    const almacen = new AlmacenSesiones(dir)
    await expect(almacen.obtener("sesion-reparada")).rejects.toBeInstanceOf(ErrorAlmacenamiento)
    const buena: Sesion = { id: "sesion-reparada", creada: "x", mensajes: [], historial: [], pendientes: [], tokens: 5, ocupada: false }
    await sembrar("sesion-reparada", JSON.stringify(buena))
    expect((await almacen.obtener("sesion-reparada")).tokens).toBe(5)
  })

  test("la purga de inactivas no recorre el mapa en cada petición pero sí expulsa pasado el intervalo", async () => {
    let reloj = 0
    const almacen = new AlmacenSesiones(dir, 10 * 60_000, () => reloj)
    await almacen.obtener("sesion-vieja-1")
    reloj = 5 * 60_000 // aún no vence la inactividad
    await almacen.obtener("sesion-otra-1")
    expect(almacen.enMemoria).toBe(2)
    reloj = 10 * 60_000 + 1 // vencida la primera (la segunda se usó a los 5 min)
    await almacen.obtener("sesion-otra-1")
    expect(almacen.enMemoria).toBe(1)
  })
})

describe("confirmación en texto libre: solo una autorización inequívoca confirma", () => {
  const uno = ["sol-004"]
  test.each([
    ["Sí, explícame las excepciones", []],
    ["sí, dame un resumen de la OC", []],
    ["dale una explicación del RC5", []],
    ["crear ejemplo de correo para el aprobador", []],
    ["ok, créala como borrador", []],
    ["sí, muéstrame el detalle antes", []],
    ["crea una simulación", []],
    ["Sí", ["sol-004"]],
    ["dale", ["sol-004"]],
    ["Confirmo, créala.", ["sol-004"]],
    ["Confirmo sol-004, créala", ["sol-004"]],
    ["procede", ["sol-004"]],
    ["adelante, crea la OC", ["sol-004"]],
    ["confirmo el valor 25 millones", ["sol-004"]],
  ])("%s", (texto, esperado) => {
    expect(casosConfirmados(texto, uno)).toEqual(esperado)
  })
})
