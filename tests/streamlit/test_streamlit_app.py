"""Pruebas de streamlit_app.py con streamlit.testing.v1.AppTest y un servidor simulado (sin red, sin Bun).

Ejecutar (no forma parte de `bun test`; requiere `pip install streamlit requests`):

    python -m unittest discover -s tests/streamlit -v

Cubre: errores 400/401/409/429/503/no JSON del servidor (se resincroniza y no se deja un mensaje fantasma), sesión
persistida en la URL (?sid=), relanzamiento del motor si murió y variables de entorno que se le pasan.
"""
import os
import unittest
from pathlib import Path
from unittest import mock

import requests
from streamlit.testing.v1 import AppTest

APP = str(Path(__file__).resolve().parents[2] / "streamlit_app.py")
SALUD = {"ok": True, "provider": "anthropic", "model": "claude-test", "requiere_clave_acceso": False}


class Resp:
    def __init__(self, status=200, datos=None, texto=None):
        self.status_code = status
        self._datos = datos
        self._texto = texto

    def json(self):
        if self._texto is not None:
            raise ValueError("no es JSON")
        return self._datos


class Servidor:
    """Servidor simulado: guarda sesiones y responde a /api/health, /api/sessions/:id y /api/chat."""

    def __init__(self, chat=None, sesiones=None, salud_ok=True):
        self.chat = chat or (lambda payload: Resp(200, {"ok": True, "reply": "Listo", "toolCalls": [], "needsConfirmation": False, "pendientes": []}))
        self.sesiones = sesiones or {}
        self.salud_ok = salud_ok
        self.posts = []
        self.gets = []

    def get(self, url, **kw):
        self.gets.append(url)
        if url.endswith("/api/health"):
            if not self.salud_ok:
                raise requests.exceptions.ConnectionError("caído")
            return Resp(200, SALUD)
        sid = url.rsplit("/", 1)[-1]
        if sid in self.sesiones:
            return Resp(200, self.sesiones[sid])
        return Resp(404, {"ok": False, "error": "sesión no encontrada"})

    def post(self, url, json=None, **kw):
        self.posts.append(json)
        return self.chat(json)


def correr(servidor, query=None, entorno=None):
    """Crea el AppTest con requests y subprocess simulados; devuelve (at, popen)."""
    popen = mock.MagicMock()
    parches = [
        mock.patch("requests.get", side_effect=servidor.get),
        mock.patch("requests.post", side_effect=servidor.post),
        mock.patch("subprocess.Popen", popen),
        mock.patch("subprocess.run"),
        mock.patch.dict(os.environ, entorno or {}, clear=False),
    ]
    for p in parches:
        p.start()
    at = AppTest.from_file(APP, default_timeout=30)
    for k, v in (query or {}).items():
        at.query_params[k] = v
    at.run()
    return at, popen, parches


class Base(unittest.TestCase):
    def tearDown(self):
        mock.patch.stopall()

    def enviar(self, at, texto):
        at.chat_input[0].set_value(texto).run()

    def textos(self, at):
        return [m.markdown[0].value for m in at.chat_message if m.markdown]


class ErroresDelServidor(Base):
    def probar(self, respuesta, esperado):
        srv = Servidor(chat=lambda p: respuesta)
        at, _, _ = correr(srv)
        self.enviar(at, "Crea la OC de sol-001")
        self.assertFalse(at.exception, at.exception)
        textos = self.textos(at)
        self.assertTrue(any(esperado in t for t in textos), textos)
        self.assertEqual(len(srv.posts), 1)
        return at, textos

    def test_429_tope_diario_se_muestra(self):
        self.probar(Resp(429, {"ok": False, "error": "tope diario alcanzado"}), "tope diario alcanzado")

    def test_400_solicitud_invalida_se_muestra(self):
        self.probar(Resp(400, {"ok": False, "error": "mensaje vacío"}), "mensaje vacío")

    def test_401_explica_la_clave_y_no_deja_mensaje_fantasma(self):
        at, textos = self.probar(Resp(401, {"ok": False, "error": "no autorizado"}), "Clave de acceso")
        self.assertNotIn("Crea la OC de sol-001", textos)  # el servidor no lo procesó ni lo tiene en su historial

    def test_409_sesion_ocupada_resincroniza_con_el_servidor(self):
        srv = Servidor(chat=lambda p: Resp(409, {"ok": False, "error": "la sesión está procesando otro mensaje"}))
        at, _, _ = correr(srv)
        sid = at.session_state["session_id"]
        srv.sesiones[sid] = {"historial": [{"rol": "usuario", "texto": "Crea la OC de sol-001"}], "pendientes": []}
        self.enviar(at, "Crea la OC de sol-001")
        self.assertFalse(at.exception, at.exception)
        textos = self.textos(at)
        self.assertTrue(any("procesando otro mensaje" in t for t in textos), textos)
        self.assertEqual(textos.count("Crea la OC de sol-001"), 1)  # sin duplicar el mensaje
        self.assertTrue(any(u.endswith("/api/sessions/" + sid) for u in srv.gets))

    def test_503_servidor_ocupado(self):
        self.probar(Resp(503, {"ok": False, "error": "servidor ocupado"}), "servidor ocupado")

    def test_respuesta_que_no_es_json_resincroniza_y_no_revienta(self):
        srv = Servidor(chat=lambda p: Resp(502, texto="<html>Bad gateway</html>"))
        at, _, _ = correr(srv)
        sid = at.session_state["session_id"]
        self.enviar(at, "hola")
        self.assertFalse(at.exception, at.exception)
        self.assertTrue(any("No se pudo completar la petición" in t for t in self.textos(at)))
        self.assertTrue(any(u.endswith("/api/sessions/" + sid) for u in srv.gets))

    def test_fallo_de_red_no_revienta(self):
        def falla(_):
            raise requests.exceptions.ConnectionError("sin red")

        srv = Servidor(chat=falla)
        at, _, _ = correr(srv)
        self.enviar(at, "hola")
        self.assertFalse(at.exception, at.exception)
        self.assertTrue(any("No se pudo completar la petición" in t for t in self.textos(at)))

    def test_respuesta_correcta_muestra_pendientes_y_botones(self):
        ok = Resp(200, {"ok": True, "reply": "¿Confirmas?", "toolCalls": [], "needsConfirmation": True, "pendientes": ["sol-001", "sol-004"]})
        srv = Servidor(chat=lambda p: ok)
        at, _, _ = correr(srv)
        self.enviar(at, "valida")
        etiquetas = [b.label for b in at.button]
        self.assertIn("✅ Confirmar sol-001", etiquetas)
        self.assertIn("✅ Confirmar sol-004", etiquetas)


class SesionEnLaUrl(Base):
    def test_se_publica_el_session_id_en_la_url(self):
        at, _, _ = correr(Servidor())
        self.assertEqual(at.query_params["sid"], [at.session_state["session_id"]] if isinstance(at.query_params["sid"], list) else at.session_state["session_id"])

    def test_recarga_con_sid_recupera_conversacion_y_pendientes(self):
        sesion = {
            "historial": [
                {"rol": "usuario", "texto": "Valida sol-004"},
                {"rol": "asistente", "texto": "Necesita confirmación", "toolCalls": [], "needsConfirmation": True},
            ],
            "pendientes": ["sol-004"],
        }
        srv = Servidor(sesiones={"sesion-guardada-1": sesion})
        at, _, _ = correr(srv, query={"sid": "sesion-guardada-1"})
        self.assertFalse(at.exception, at.exception)
        self.assertEqual(at.session_state["session_id"], "sesion-guardada-1")
        self.assertEqual(self.textos(at), ["Valida sol-004", "Necesita confirmación"])
        self.assertIn("✅ Confirmar sol-004", [b.label for b in at.button])

    def test_sid_invalido_en_la_url_se_ignora(self):
        at, _, _ = correr(Servidor(), query={"sid": "../../etc/passwd"})
        self.assertNotEqual(at.session_state["session_id"], "../../etc/passwd")

    def test_nueva_sesion_cambia_el_sid(self):
        at, _, _ = correr(Servidor())
        antes = at.session_state["session_id"]
        next(b for b in at.button if b.label == "Nueva sesión").click().run()
        self.assertNotEqual(at.session_state["session_id"], antes)


class MotorDeFondo(Base):
    def test_si_el_motor_murio_se_relanza_con_host_local_y_los_limites_configurados(self):
        estado = {"lanzado": False}
        srv = Servidor(salud_ok=False)

        def get(url, **kw):
            if url.endswith("/api/health") and estado["lanzado"]:
                return Resp(200, SALUD)
            return srv.get(url, **kw)

        popen = mock.MagicMock(side_effect=lambda *a, **k: estado.update(lanzado=True))
        entorno = {"MAX_TURNOS_SIMULTANEOS": "3", "MAX_TOKENS_POR_DIA": "5000"}
        with mock.patch("requests.get", side_effect=get), mock.patch("subprocess.Popen", popen), mock.patch("subprocess.run"), \
                mock.patch("shutil.which", return_value="bun"), mock.patch("time.sleep"), mock.patch.dict(os.environ, entorno):
            at = AppTest.from_file(APP, default_timeout=30)
            at.run()
        self.assertFalse(at.exception, at.exception)
        self.assertTrue(popen.called, "debía lanzar Bun")
        env = popen.call_args.kwargs["env"]
        self.assertEqual(env["HOST"], "127.0.0.1")
        self.assertEqual(env["MAX_TURNOS_SIMULTANEOS"], "3")
        self.assertEqual(env["MAX_TOKENS_POR_DIA"], "5000")


if __name__ == "__main__":
    unittest.main()
