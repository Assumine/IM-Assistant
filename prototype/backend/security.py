import base64
import hashlib
import hmac
import json
import time
from pathlib import Path
from urllib.parse import urlsplit


LOCAL_HOSTS = {"127.0.0.1", "localhost", "::1"}
SESSION_COOKIE = "codync_session"
SESSION_TTL_SECONDS = 30 * 24 * 60 * 60


class SecurityConfigurationError(ValueError):
    pass


def basic_authorization(username: str, password: str) -> str:
    encoded = base64.b64encode(f"{username}:{password}".encode("utf-8")).decode("ascii")
    return f"Basic {encoded}"


class BasicAuth:
    def __init__(self, credential_sha256: str, realm: str = "Codync"):
        digest = credential_sha256.strip().lower()
        if len(digest) != 64 or any(character not in "0123456789abcdef" for character in digest):
            raise SecurityConfigurationError("访问凭据摘要无效")
        self.credential_sha256 = digest
        self.realm = realm.strip() or "Codync"

    @classmethod
    def from_file(cls, path: Path):
        try:
            document = json.loads(path.read_text(encoding="utf-8-sig"))
        except (OSError, ValueError) as error:
            raise SecurityConfigurationError("无法读取访问凭据文件") from error
        if not isinstance(document, dict):
            raise SecurityConfigurationError("访问凭据文件格式无效")
        realm = document.get("realm", "Codync")
        if not isinstance(realm, str):
            raise SecurityConfigurationError("访问凭据 realm 无效")
        return cls(document.get("credential_sha256", ""), realm)

    def accepts(self, authorization: str | None) -> bool:
        if not authorization:
            return False
        candidate = hashlib.sha256(authorization.encode("utf-8")).hexdigest()
        return hmac.compare_digest(candidate, self.credential_sha256)

    def accepts_credentials(self, username: str, password: str) -> bool:
        return self.accepts(basic_authorization(username, password))

    def issue_session(self, ttl_seconds: int = SESSION_TTL_SECONDS, now: int | None = None):
        expires_at = int(time.time() if now is None else now) + ttl_seconds
        signature = self._session_signature(expires_at)
        return f"v1.{expires_at}.{signature}", expires_at

    def accepts_session(self, token: str | None, now: int | None = None) -> bool:
        if not token:
            return False
        parts = token.split(".")
        if len(parts) != 3 or parts[0] != "v1" or not parts[1].isdigit():
            return False
        expires_at = int(parts[1])
        if expires_at <= int(time.time() if now is None else now):
            return False
        return hmac.compare_digest(parts[2], self._session_signature(expires_at))

    def _session_signature(self, expires_at: int) -> str:
        key = bytes.fromhex(self.credential_sha256)
        message = f"codync-session-v1:{expires_at}".encode("ascii")
        return hmac.new(key, message, hashlib.sha256).hexdigest()


def credential_digest(username: str, password: str) -> str:
    return hashlib.sha256(basic_authorization(username, password).encode("utf-8")).hexdigest()


class AccessPolicy:
    def __init__(self, port, allowed_hosts=(), allowed_origins=(), allow_cloudflare_quick_tunnel=False):
        self.port = port
        self.allowed_hosts = {item.strip().lower().rstrip(".") for item in allowed_hosts if item.strip()}
        self.allowed_origins = {item.strip().lower().rstrip("/") for item in allowed_origins if item.strip()}
        self.allow_cloudflare_quick_tunnel = allow_cloudflare_quick_tunnel
        self.local_hosts = {f"127.0.0.1:{port}", f"localhost:{port}", f"[::1]:{port}"}
        self.local_origins = {f"http://{host}" for host in self.local_hosts}

    def is_public(self):
        return bool(self.allowed_hosts or self.allowed_origins or self.allow_cloudflare_quick_tunnel)

    def _host_allowed(self, host: str):
        normalized = host.strip().lower().rstrip(".")
        if normalized in self.local_hosts or normalized in self.allowed_hosts:
            return True
        if self.allow_cloudflare_quick_tunnel:
            hostname = urlsplit(f"//{normalized}").hostname or ""
            return hostname.endswith(".trycloudflare.com")
        return False

    def check(self, host: str, origin: str | None, fetch_site: str | None, *, allow_null_origin=False):
        if not self._host_allowed(host):
            raise PermissionError("Host 不在允许列表")
        if fetch_site == "cross-site":
            raise PermissionError("拒绝跨站请求")
        if not origin:
            return
        normalized_origin = origin.strip().lower().rstrip("/")
        if allow_null_origin and normalized_origin == "null":
            return
        normalized_host = host.strip().lower().rstrip(".")
        host_name = (urlsplit(f"//{normalized_host}").hostname or "").lower()
        parsed_origin = urlsplit(normalized_origin)
        if (
            parsed_origin.scheme in {"http", "https"}
            and parsed_origin.hostname
            and parsed_origin.hostname.lower() == host_name
            and not parsed_origin.username
            and not parsed_origin.password
        ):
            return
        if normalized_origin in self.local_origins or normalized_origin in self.allowed_origins:
            return
        if self.allow_cloudflare_quick_tunnel:
            normalized_host = host.strip().lower().rstrip(".")
            hostname = urlsplit(f"//{normalized_host}").hostname or ""
            if hostname.endswith(".trycloudflare.com") and normalized_origin == f"https://{normalized_host}":
                return
        raise PermissionError("Origin 不在允许列表")
