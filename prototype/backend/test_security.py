import base64
import unittest
from contextlib import contextmanager
from http.cookiejar import CookieJar
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Thread
from urllib.error import HTTPError
from urllib.parse import urlencode
from urllib.request import HTTPCookieProcessor, Request, build_opener

from security import AccessPolicy, BasicAuth, SESSION_COOKIE, credential_digest
from server import LocalServer


class SecurityTests(unittest.TestCase):
    def test_basic_auth_uses_digest_and_rejects_other_credentials(self):
        digest = credential_digest("codync", "secret value")
        auth = BasicAuth(digest)
        encoded = base64.b64encode(b"codync:secret value").decode()
        self.assertTrue(auth.accepts(f"Basic {encoded}"))
        self.assertFalse(auth.accepts("Basic codync:wrong"))

    def test_local_and_quick_tunnel_policy(self):
        local = AccessPolicy(19422)
        local.check("127.0.0.1:19422", "http://127.0.0.1:19422", "same-origin")
        with self.assertRaises(PermissionError):
            local.check("public.trycloudflare.com", None, None)

        public = AccessPolicy(19422, allow_cloudflare_quick_tunnel=True)
        public.check("sample.trycloudflare.com", "https://sample.trycloudflare.com", "same-origin")
        with self.assertRaises(PermissionError):
            public.check("sample.trycloudflare.com", "https://attacker.example", "same-origin")
        with self.assertRaises(PermissionError):
            public.check("sample.trycloudflare.com", None, "cross-site")

    def test_signed_session_expires_and_rejects_tampering(self):
        auth = BasicAuth(credential_digest("codync", "secret value"))
        token, expires_at = auth.issue_session(ttl_seconds=60, now=100)
        self.assertTrue(auth.accepts_session(token, now=159))
        self.assertFalse(auth.accepts_session(token, now=expires_at))
        self.assertFalse(auth.accepts_session(token[:-1] + ("0" if token[-1] != "0" else "1"), now=101))

    def test_public_policy_allows_null_origin_only_for_login(self):
        public = AccessPolicy(19422, allowed_hosts={"example.test", "example.test:47072"}, allowed_origins={"https://example.test"})
        with self.assertRaises(PermissionError):
            public.check("example.test", "null", "same-origin")
        public.check("example.test", "null", "same-origin", allow_null_origin=True)
        public.check("example.test:47072", "https://example.test", "same-origin")
        public.check("example.test:47072", "https://example.test:47072", "same-origin")
        with self.assertRaises(PermissionError):
            public.check("example.test", "null", "cross-site", allow_null_origin=True)
        with self.assertRaises(PermissionError):
            public.check("example.test:47072", "https://attacker.test", "same-origin", allow_null_origin=True)

    def test_basic_auth_file_validation(self):
        with TemporaryDirectory() as directory:
            path = Path(directory) / "auth.json"
            path.write_text('{"realm":"IM-Assistant","credential_sha256":"' + "a" * 64 + '"}', encoding="utf-8")
            self.assertEqual(BasicAuth.from_file(path).realm, "IM-Assistant")


class LoginFlowTests(unittest.TestCase):
    def test_custom_login_sets_http_only_session_and_never_challenges_browser(self):
        class Workspace:
            def snapshot(self):
                return {"ok": True}

        with TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            (root / "login.html").write_text("<!doctype html><title>Login</title>", encoding="utf-8")
            (root / "index.html").write_text("<!doctype html><title>Codync</title>", encoding="utf-8")
            server = LocalServer(0, Workspace(), root, basic_auth=BasicAuth(credential_digest("codync", "secret")))

            @contextmanager
            def running():
                thread = Thread(target=server.serve_forever, daemon=True)
                thread.start()
                try:
                    yield f"http://127.0.0.1:{server.server_port}"
                finally:
                    server.shutdown()
                    server.server_close()
                    thread.join()

            with running() as base:
                cookies = CookieJar()
                opener = build_opener(HTTPCookieProcessor(cookies))
                login_page = opener.open(base + "/", timeout=5)
                self.assertIn("Login", login_page.read().decode("utf-8"))

                with self.assertRaises(HTTPError) as unauthorized:
                    opener.open(base + "/api/state", timeout=5)
                self.assertEqual(unauthorized.exception.code, 401)
                self.assertIsNone(unauthorized.exception.headers.get("WWW-Authenticate"))

                response = opener.open(Request(
                    base + "/login",
                    data=urlencode({"username": "codync", "password": "secret"}).encode("utf-8"),
                    headers={"Content-Type": "application/x-www-form-urlencoded"},
                    method="POST",
                ), timeout=5)
                self.assertEqual(response.geturl(), base + "/")
                session_cookies = [cookie for cookie in cookies if cookie.name == SESSION_COOKIE]
                self.assertEqual(len(session_cookies), 1)
                self.assertIn("HttpOnly", session_cookies[0]._rest)
                self.assertEqual(session_cookies[0]._rest.get("SameSite"), "Strict")

                authenticated = opener.open(base + "/api/state", timeout=5)
                self.assertEqual(authenticated.status, 200)


if __name__ == "__main__":
    unittest.main()
