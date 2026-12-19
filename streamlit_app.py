import os
import shutil
import subprocess
import time
import uuid
from pathlib import Path

import requests
import streamlit as st

ROOT = Path(__file__).resolve().parent
BACKEND_PORT = int(os.environ.get("BACKEND_PORT", "3001"))
BACKEND_URL = f"http://127.0.0.1:{BACKEND_PORT}"
# Lectura máxima de un turno. Debe cubrir varias llamadas al modelo: si el cliente corta, el servidor cancela el turno.
TIMEOUT_TURNO_S = int(os.environ.get("TIMEOUT_TURNO_S", "600"))

st.set_page_config(
    page_title="Agente de Órdenes de Compra · SAP",
    page_icon="📦",
    layout="centered",
)


def _obtener_secreto(clave: str, defecto: str = "") -> str:
    try:
        if clave in st.secrets:
            return str(st.secrets[clave])
    except Exception:
        pass
    return os.environ.get(clave, defecto)


def _asegurar_bun() -> str:
    bun_bin = shutil.which("bun")
    if bun_bin:
        return bun_bin
    candidato = Path.home() / ".bun" / "bin" / ("bun.exe" if os.name == "nt" else "bun")
    if candidato.exists():
        return str(candidato)
    subprocess.run(
        ["bash", "-c", "curl -fsSL https://bun.sh/install | bash"],
        check=True,
        cwd=str(ROOT),
    )
    return str(candidato)


@st.cache_resource(show_spinner="Iniciando motor de órdenes de compra (Bun + SAP Mock)...")
def iniciar_backend() -> str:
    try:
        r = requests.get(f"{BACKEND_URL}/api/health", timeout=1.5)
        if r.status_code == 200:
            return BACKEND_URL
    except Exception:
        pass

    bun_bin = _asegurar_bun()
    if not (ROOT / "node_modules").exists():
        subprocess.run([bun_bin, "install"], check=True, cwd=str(ROOT))

    env = os.environ.copy()
    env["PORT"] = str(BACKEND_PORT)
    # El motor solo lo consume este proceso de Streamlit: no se expone en otras interfaces de red.
    env["HOST"] = "127.0.0.1"
    for k in (
        "ANTHROPIC_API_KEY",
        "LLM_PROVIDER",
        "LLM_MODEL",
        "MAX_ITERACIONES_POR_TURNO",
        "MAX_TOKENS_POR_SESION",
        "MAX_TOKENS_POR_DIA",
        "MAX_TURNOS_SIMULTANEOS",
        "LLM_TIMEOUT_MS",
        "ACCESS_KEY",
    ):
        val = _obtener_secreto(k)
        if val:
            env[k] = val

    subprocess.Popen(
        [bun_bin, "src/server.ts"],
        cwd=str(ROOT),
        env=env,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )

    for _ in range(40):
        try:
            r = requests.get(f"{BACKEND_URL}/api/health", timeout=1.5)
            if r.status_code == 200:
                return BACKEND_URL
        except Exception:
            time.sleep(0.5)
    return BACKEND_URL


def _backend_vivo() -> bool:
    try:
        return requests.get(f"{BACKEND_URL}/api/health", timeout=1.5).status_code == 200
    except Exception:
        return False


def asegurar_backend() -> str:
    """`st.cache_resource` solo ejecuta `iniciar_backend` una vez por proceso: si Bun muere después
    (OOM, reinicio del contenedor...), la app quedaría "sin conexión" para siempre. Se verifica la salud
    en cada ejecución y, si el motor no responde, se limpia la caché y se relanza."""
    url = iniciar_backend()
    if _backend_vivo():
        return url
    iniciar_backend.clear()
    return iniciar_backend()


url_base = asegurar_backend()

def _sid_valido(valor: object) -> bool:
    return isinstance(valor, str) and 8 <= len(valor) <= 64 and all(c.isalnum() or c in "-_" for c in valor)


# La sesión vive en la URL (?sid=...): un F5 o una reconexión del websocket de Streamlit crea un
# st.session_state nuevo, y sin esto se perdería la conversación y los casos pendientes de confirmación.
_nueva_sesion_en_url = False
if "session_id" not in st.session_state:
    _sid_url = st.query_params.get("sid")
    if _sid_valido(_sid_url):
        st.session_state.session_id = _sid_url
    else:
        st.session_state.session_id = str(uuid.uuid4())
    _nueva_sesion_en_url = True
if st.query_params.get("sid") != st.session_state.session_id:
    st.query_params["sid"] = st.session_state.session_id
if "mensajes" not in st.session_state:
    st.session_state.mensajes = []
if "pendientes" not in st.session_state:
    st.session_state.pendientes = []
if "needs_confirmation" not in st.session_state:
    st.session_state.needs_confirmation = False
if "clave_acceso" not in st.session_state:
    st.session_state.clave_acceso = _obtener_secreto("ACCESS_KEY", "")

try:
    salud = requests.get(f"{url_base}/api/health", timeout=3).json()
except Exception:
    salud = {"ok": False, "error": "Backend no disponible"}

col1, col2 = st.columns([3, 1])
with col1:
    st.subheader("Agente de Órdenes de Compra · SAP")
    st.caption("Lee el paquete, valida controles RC1–RC10, arma la OC y la crea solo con tu confirmación.")
with col2:
    if salud.get("ok"):
        st.caption(f"🟢 `{salud.get('provider')} · {salud.get('model')}`")
    else:
        st.caption("🔴 Modelo no configurado")
    if st.button("Nueva sesión", use_container_width=True):
        st.session_state.session_id = str(uuid.uuid4())
        st.query_params["sid"] = st.session_state.session_id
        st.session_state.mensajes = []
        st.session_state.pendientes = []
        st.session_state.needs_confirmation = False
        st.rerun()

if salud.get("requiere_clave_acceso"):
    st.session_state.clave_acceso = st.text_input(
        "Clave de acceso",
        value=st.session_state.clave_acceso,
        type="password",
        help="Clave definida en ACCESS_KEY (por defecto en demo: periferia-reto03-demo)",
    )


def _cabeceras() -> dict:
    headers = {"content-type": "application/json"}
    if st.session_state.clave_acceso:
        headers["x-access-key"] = st.session_state.clave_acceso
    return headers


def sincronizar_desde_servidor() -> bool:
    """El servidor es la fuente de verdad de la conversación. Tras un timeout, un 409 o una ejecución
    interrumpida, la copia local puede haber perdido la respuesta (y los pendientes de confirmación):
    se reconstruye desde GET /api/sessions/:id."""
    try:
        res = requests.get(
            f"{url_base}/api/sessions/{st.session_state.session_id}", headers=_cabeceras(), timeout=10
        )
        if res.status_code != 200:
            return False
        sesion = res.json()
    except Exception:
        return False
    historial = sesion.get("historial") or []
    st.session_state.mensajes = [
        {"rol": h.get("rol"), "texto": h.get("texto", ""), "toolCalls": h.get("toolCalls") or []} for h in historial
    ]
    st.session_state.pendientes = sesion.get("pendientes") or []
    ultimo = historial[-1] if historial else {}
    st.session_state.needs_confirmation = bool(ultimo.get("rol") == "asistente" and ultimo.get("needsConfirmation"))
    if ultimo.get("rol") == "usuario":
        st.session_state.mensajes.append(
            {"rol": "asistente", "texto": "⏳ El turno anterior sigue en curso en el servidor. Espera unos segundos y vuelve a enviar.", "toolCalls": []}
        )
    return True


def enviar_turno(texto: str, confirmar: list[str] | None = None) -> None:
    st.session_state.mensajes.append({"rol": "usuario", "texto": texto})
    st.session_state.needs_confirmation = False
    payload: dict = {"sessionId": st.session_state.session_id, "message": texto}
    if confirmar:
        payload["confirmar"] = confirmar
    # Marca de turno en curso: si un clic de Streamlit interrumpe esta ejecución antes de guardar la
    # respuesta, la siguiente ejecución lo detecta y se resincroniza con el servidor.
    st.session_state.turno_en_curso = True
    with st.spinner("El agente está trabajando…"):
        try:
            # Lectura larga: un turno puede encadenar varias llamadas al modelo. Si el cliente corta antes,
            # el servidor cancela el turno; la UI se resincroniza y muestra lo que alcanzó a hacer.
            res = requests.post(
                f"{url_base}/api/chat", json=payload, headers=_cabeceras(), timeout=(5, TIMEOUT_TURNO_S)
            )
            datos = res.json()
            if not datos.get("ok"):
                # 400/401/409/429/503/500...: el servidor no procesó el mensaje (o lo dejó a medias). Se muestra su
                # error y se reconstruye la conversación desde el servidor, que es la fuente de verdad.
                error = datos.get("error", "Error desconocido")
                if res.status_code == 401:
                    error = "Clave de acceso incorrecta o ausente. Ingrésala arriba y repite el mensaje."
                sincronizado = sincronizar_desde_servidor()
                if not sincronizado and st.session_state.mensajes and st.session_state.mensajes[-1].get("rol") == "usuario":
                    st.session_state.mensajes.pop()  # no se procesó: no dejar un mensaje que el servidor no tiene
                st.session_state.mensajes.append({"rol": "asistente", "texto": f"⚠️ {error}", "toolCalls": []})
            else:
                st.session_state.mensajes.append(
                    {
                        "rol": "asistente",
                        "texto": datos.get("reply", ""),
                        "toolCalls": datos.get("toolCalls", []),
                    }
                )
                st.session_state.needs_confirmation = bool(datos.get("needsConfirmation"))
                st.session_state.pendientes = datos.get("pendientes", [])
        except requests.exceptions.ReadTimeout:
            sincronizar_desde_servidor()
            st.session_state.mensajes.append(
                {"rol": "asistente", "texto": "⚠️ El turno tardó demasiado y se canceló. Arriba está lo que el servidor alcanzó a registrar.", "toolCalls": []}
            )
        except Exception as exc:
            # Red caída o respuesta que no es JSON (p. ej. un proxy devolviendo HTML): el turno pudo haberse
            # procesado igualmente, así que se consulta al servidor en vez de suponer.
            sincronizar_desde_servidor()
            st.session_state.mensajes.append(
                {"rol": "asistente", "texto": f"⚠️ No se pudo completar la petición ({type(exc).__name__}). Revisa que el servidor esté activo y reintenta.", "toolCalls": []}
            )
    # Sin `finally` a propósito: la interrupción de Streamlit (BaseException) debe dejar la marca puesta.
    st.session_state.turno_en_curso = False


if _nueva_sesion_en_url and not st.session_state.mensajes:
    # Recarga de la página o reconexión: se recupera la conversación guardada en el servidor (404 → sesión nueva).
    sincronizar_desde_servidor()

if st.session_state.get("turno_en_curso"):
    # La ejecución anterior se interrumpió con una petición en vuelo: la respuesta pudo perderse localmente.
    st.session_state.turno_en_curso = False
    sincronizar_desde_servidor()

if not st.session_state.mensajes:
    st.markdown("**Sugerencias rápidas:**")
    sugerencias = [
        'Procesa la solicitud "sol-004". Muéstrame la OC como quedaría en SAP, qué validaciones pasó y cuáles no, y no la crees hasta que yo lo confirme.',
        'Procesa la solicitud "sol-001".',
        "Procesa todas las solicitudes (sol-001 a sol-006) y dame un resumen por caso, sin crear las que requieran confirmación.",
        '¿Por qué está bloqueada la solicitud "sol-003" y qué debo pedir?',
    ]
    for idx, sug in enumerate(sugerencias):
        if st.button(sug, key=f"sug_{idx}", use_container_width=True):
            enviar_turno(sug)
            st.rerun()

for msg in st.session_state.mensajes:
    with st.chat_message("user" if msg["rol"] == "usuario" else "assistant"):
        for tc in msg.get("toolCalls") or []:
            icono = "🔧" if tc.get("ok") else "⚠️"
            with st.expander(f"{icono} `{tc.get('nombre')}` — {tc.get('resumen', '')}"):
                st.json(tc.get("argumentos", {}))
                if tc.get("nota"):
                    st.warning(tc["nota"])
        st.markdown(msg["texto"])

if st.session_state.needs_confirmation and st.session_state.pendientes:
    pendientes_str = ", ".join(st.session_state.pendientes)
    st.warning(
        f"⏸️ **El agente espera tu confirmación** · Pendiente: `{pendientes_str}`. "
        "Nada se crea sin tu confirmación explícita, caso por caso."
    )
    cols = st.columns(len(st.session_state.pendientes) + 1)
    for i, caso in enumerate(st.session_state.pendientes):
        if cols[i].button(f"✅ Confirmar {caso}", key=f"conf_{caso}", type="primary", use_container_width=True):
            enviar_turno(f"Confirmo {caso}, créala.", [caso])
            st.rerun()
    if cols[-1].button("No crear", key="conf_no", use_container_width=True):
        enviar_turno("No, todavía no la crees.")
        st.rerun()

entrada = st.chat_input("Escribe, por ejemplo: procesa la solicitud sol-006")
if entrada:
    enviar_turno(entrada)
    st.rerun()
