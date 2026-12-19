// Punto de entrada: compone la app (src/app.ts) con las dependencias reales y la sirve con Bun.
import { ConsumoDiario } from "./agent/consumo.ts"
import { AlmacenSesiones } from "./agent/sesiones.ts"
import { crearApp } from "./app.ts"
import { LimiteConcurrencia } from "./concurrencia.ts"
import { config } from "./config.ts"
import { ErrorProveedor, type ProveedorLLM } from "./llm/adapter.ts"
import { crearProveedor } from "./llm/index.ts"

const directorio = process.cwd()

let llm: ProveedorLLM | null = null
let errorConfiguracion = ""
try {
  llm = crearProveedor()
} catch (error) {
  errorConfiguracion = error instanceof ErrorProveedor ? error.message : "Configuración del modelo inválida."
}

export const app = crearApp({
  directorio,
  llm,
  errorConfiguracion,
  sesiones: new AlmacenSesiones(directorio),
  // Tope global diario de tokens (persistido en out/): abrir sesiones nuevas o reiniciar el servidor
  // no permite saltarse el control de costo. En hosting con disco efímero el archivo se pierde al reiniciar.
  consumo: new ConsumoDiario(directorio, config.maxTokensDia),
  // Cupo global de turnos en curso: acota el exceso posible del tope diario y la carga al proveedor.
  turnos: new LimiteConcurrencia(config.maxTurnosSimultaneos),
  config: {
    proveedor: config.proveedor,
    modelo: config.modelo,
    claveAcceso: config.claveAcceso,
    maxIteraciones: config.maxIteraciones,
    maxTokensSesion: config.maxTokensSesion,
  },
})

export default {
  port: config.puerto,
  fetch: app.fetch,
  // Un turno encadena varias llamadas al modelo y no escribe bytes hasta terminar: se fija el máximo de Bun
  // (255 s) para no depender del valor por defecto (10 s) en cualquier plataforma o versión.
  idleTimeout: 255,
  // El cuerpo válido de /api/chat pesa pocos KB (mensaje ≤ 4000 caracteres): se rechaza lo demás antes de parsearlo.
  maxRequestBodySize: 64 * 1024,
  // HOST=127.0.0.1 deja el servidor solo en loopback (lo usa el backend lanzado por Streamlit).
  ...(process.env["HOST"] ? { hostname: process.env["HOST"] } : {}),
}

console.log(`Agente de órdenes de compra en http://localhost:${config.puerto} · proveedor ${config.proveedor} · modelo ${config.modelo}${llm ? "" : ` · ⚠️ ${errorConfiguracion}`}`)
