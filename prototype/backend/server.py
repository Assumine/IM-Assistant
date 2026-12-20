import argparse
import gzip
import json
import mimetypes
import os
import re
import sys
import webbrowser
from hashlib import sha256
from email.utils import formatdate
from functools import lru_cache
from http.cookies import CookieError, SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlsplit

import paths
import plugin_worker
import proposals
from models import Models
from device_terminal import METHODS as TERMINAL_METHODS
from security import (
    SESSION_COOKIE,
    SESSION_TTL_SECONDS,
    AccessPolicy,
    BasicAuth,
    SecurityConfigurationError,
)
from state import ApiError, Workspace
from voting import VoteError


PUBLIC_STATIC_FILES = {
    "/5f9c19e481c123502aae3ef169ce7a11.txt",
    "/favicon.ico",
    "/favicon-16.png",
    "/favicon-32.png",
    "/apple-touch-icon.png",
    "/icon-192.png",
    "/icon-512.png",
    "/site.webmanifest",
}
FINGERPRINTED_ASSET = re.compile(r".+-[A-Za-z0-9_-]{8,}\.[A-Za-z0-9]+")
COMPRESSIBLE_ASSETS = {".js", ".mjs", ".css", ".svg", ".wasm"}


@lru_cache(maxsize=16)
def gzip_asset(target, mtime_ns, size):
    # Modification time and size invalidate the cached representation when a file is replaced.
    return gzip.compress(target.read_bytes(), compresslevel=6, mtime=0)


def accepts_gzip(header):
    qualities = {}
    for item in header.lower().split(","):
        encoding, _, parameter = item.strip().partition(";")
        quality = parameter.strip().removeprefix("q=") if parameter else "1"
        try:
            qualities[encoding] = float(quality)
        except ValueError:
            continue
    return 0 < qualities.get("gzip", qualities.get("*", 0)) <= 1

VOTING_ROUTES = (
    ("POST", r"/api/groups/([\w-]+)/voting-sessions", "create"),
    ("GET", r"/api/groups/([\w-]+)/voting-sessions", "list"),
    ("GET", r"/api/groups/([\w-]+)/voting-permissions", "permissions"),
    ("POST", r"/api/groups/([\w-]+)/voting-permissions/requests/([\w-]+)/decision", "decide_permission"),
    ("DELETE", r"/api/groups/([\w-]+)/voting-permissions/([\w-]+)", "revoke_permission"),
    ("GET", r"/api/voting-sessions/pending", "list"),
    ("GET", r"/api/voting-sessions/([\w-]+)", "get"),
    ("GET", r"/api/voting-sessions/([\w-]+)/export", "export"),
    ("POST", r"/api/voting-sessions/([\w-]+)/stop", "stop"),
    ("POST", r"/api/voting-sessions/([\w-]+)/reports/([\w-]+)/decision", "decide"),
)


ROUTES = (
    ("GET", r"/api/sandbox", "sandbox_overview"),
    ("POST", r"/api/sandbox/files/([\w-]+)", "sandbox_files"),
    ("GET", r"/api/sandbox/requests/([0-9a-f]{32})", "sandbox_preview"),
    ("POST", r"/api/sandbox/requests/([0-9a-f]{32})/decision", "sandbox_decide"),
    ("GET", r"/api/module-grants", "module_grant_status"),
    ("GET", r"/api/capabilities", "list_capabilities"),
    ("POST", r"/api/module-grants/(threads|workflows)", "grant_module"),
    ("DELETE", r"/api/module-grants/(threads|workflows)", "revoke_module"),
    ("GET", r"/api/threads", "list_threads"),
    ("GET", r"/api/threads/([\w-]+)", "get_thread"),
    ("POST", r"/api/threads", "create_thread"),
    ("POST", r"/api/threads/([\w-]+)/messages", "send_thread_message"),
    ("POST", r"/api/threads/([\w-]+)/messages/([\w-]+)/cancel-send", "cancel_thread_send"),
    ("POST", r"/api/threads/([\w-]+)/stop", "stop_thread"),
    ("DELETE", r"/api/threads/([\w-]+)", "delete_thread"),
    ("POST", r"/api/bots/([\w-]+)/agent-tools", "execute_agent_tool"),
    ("POST", r"/api/bots/([\w-]+)/memory/clear", "clear_bot_memory"),
    ("POST", r"/api/uploads/([\w-]+)", "append_upload"),
    ("POST", r"/api/uploads/([\w-]+)/read", "read_upload"),
    ("POST", r"/api/bots", "create_bot"),
    ("PATCH", r"/api/bots/([\w-]+)", "update_bot"),
    ("POST", r"/api/bots/([\w-]+)/promote", "promote"),
    ("POST", r"/api/bots/([\w-]+)/direct", "direct"),
    ("GET", r"/api/settings/group-summary", "get_group_summary_settings"),
    ("PATCH", r"/api/settings/group-summary", "update_group_summary_settings"),
    ("GET", r"/api/groups/([\w-]+)/context/items", "group_context_items"),
    ("POST", r"/api/groups/([\w-]+)/context/items", "confirm_group_context"),
    ("DELETE", r"/api/groups/([\w-]+)/context/items/([\w-]+)", "revoke_group_context"),
    ("GET", r"/api/groups/([\w-]+)/context/sources/([\w-]+)", "group_context_source"),
    ("POST", r"/api/groups", "create_group"),
    ("PATCH", r"/api/groups/([\w-]+)", "update_group"),
    ("DELETE", r"/api/groups/([\w-]+)", "delete_group"),
    ("DELETE", r"/api/bots/([\w-]+)", "delete_bot"),
    ("GET", r"/api/workflows", "list_workflows"),
    ("GET", r"/api/workflows/([\w-]+)", "get_workflow"),
    ("POST", r"/api/workflows", "create_workflow"),
    ("PATCH", r"/api/workflows/([\w-]+)", "update_workflow"),
    ("DELETE", r"/api/workflows/([\w-]+)", "delete_workflow"),
    ("POST", r"/api/workflows/([\w-]+)/runs", "start_workflow_run"),
    ("GET", r"/api/workflows/([\w-]+)/runs", "list_workflow_runs"),
    ("POST", r"/api/workflow-runs/([\w-]+)/stop", "stop_workflow_run"),
    ("POST", r"/api/workflow-runs/([\w-]+)/retry-review", "retry_research_review"),
    ("GET", r"/api/workflow-runs/([\w-]+)", "get_workflow_run"),
    ("POST", r"/api/workflow-steps/([\w-]+)/decision", "decide_workflow_step"),
    ("POST", r"/api/workflow-steps/([\w-]+)/retry", "retry_workflow_step"),
    ("POST", r"/api/workflow-steps/([\w-]+)/stop", "stop_workflow_step"),
    ("GET", r"/api/workflow-steps/([\w-]+)", "get_workflow_step"),
    ("GET", r"/api/workflows/([\w-]+)/versions", "workflow_versions"),
    ("GET", r"/api/workflows/([\w-]+)/versions/([\w-]+)", "workflow_version"),
    ("POST", r"/api/workflows/([\w-]+)/versions/([\w-]+)/restore", "restore_workflow_version"),
    ("POST", r"/api/groups/([\w-]+)/members", "invite"),
    ("POST", r"/api/conversations/([\w-]+)/messages", "send"),
    ("POST", r"/api/conversations/([\w-]+)/messages/([\w-]+)/cancel-send", "cancel_message_send"),
    ("POST", r"/api/conversations/([\w-]+)/stop", "stop_conversation"),
    ("PATCH", r"/api/messages/([\w-]+)/reactions", "set_reaction"),
    ("POST", r"/api/tasks", "create_task"),
    ("POST", r"/api/tasks/([\w-]+)/decision", "decide"),
    ("DELETE", r"/api/tasks/([\w-]+)", "drop_task"),
    ("PATCH", r"/api/devices/([\w-]+)", "update_device"),
    ("GET", r"/api/models", "list_models"),
    ("POST", r"/api/models", "create_model"),
    ("PATCH", r"/api/models/([\w-]+)", "update_model"),
    ("DELETE", r"/api/models/([\w-]+)", "delete_model"),
    ("POST", r"/api/models/discover", "discover_models"),
    ("POST", r"/api/models/([\w-]+)/test", "test_model"),
)


class LocalServer(ThreadingHTTPServer):
    def __init__(self, port, workspace, frontend, *, host="127.0.0.1", basic_auth=None,
                 allowed_hosts=(), allowed_origins=(), allow_cloudflare_quick_tunnel=False):
        self.workspace = workspace
        self.frontend = frontend
        self.basic_auth = basic_auth
        self.allowed_hosts = allowed_hosts
        self.allowed_origins = allowed_origins
        self.allow_cloudflare_quick_tunnel = allow_cloudflare_quick_tunnel
        super().__init__((host, port), LocalRequest)
        self.access_policy = AccessPolicy(
            self.server_port,
            self.allowed_hosts,
            self.allowed_origins,
            self.allow_cloudflare_quick_tunnel,
        )


class LocalRequest(BaseHTTPRequestHandler):
    def do_GET(self):
        self.handle_route()

    def do_POST(self):
        self.handle_route()

    def do_PATCH(self):
        self.handle_route()

    def do_DELETE(self):
        self.handle_route()

    def log_message(self, format, *args):
        pass

    def handle_route(self):
        try:
            url = urlsplit(self.path)
            path = url.path
            if path in ("/health", "/api/health"):
                self.json_response({"ok": True, "app": "codync-prototype", "demo_execution": False})
                return

            if self.command == "GET" and path in PUBLIC_STATIC_FILES:
                self.static_file(path)
                return

            login_submission = self.command == "POST" and path in ("/login", "/login.html", "/api/login")
            allow_null_origin = login_submission or (self.command == "GET" and not path.startswith("/api/"))
            self.check_request_boundary(allow_null_origin=allow_null_origin)

            if path in ("/login", "/login.html"):
                if self.command == "GET":
                    if self.is_authenticated():
                        self.redirect_response("/")
                    else:
                        self.static_file("/login.html")
                    return
                if self.command == "POST":
                    self.login(form_submission=True)
                    return
            if self.command == "POST" and path == "/api/login":
                self.login()
                return
            if self.command == "POST" and path == "/api/logout":
                self.logout(redirect=False)
                return
            if self.command == "GET" and path == "/logout":
                self.logout(redirect=True)
                return

            if self.command == "POST" and (device_request := re.fullmatch(
                    r"/api/pc/([A-Za-z0-9_-]{1,64})/(poll|start|finish)", path)):
                device, operation = device_request.groups()
                dispatch = self.server.workspace.pc
                dispatch.authenticate(device, self.headers.get("Authorization", ""))
                self.json_response(dispatch.exchange(device, operation, self.read_payload()))
                return

            if not self.is_authenticated():
                if self.command == "GET" and not path.startswith("/api/"):
                    self.redirect_response("/login")
                    return
                raise ApiError("需要登录", 401)

            if match := re.fullmatch(r"/api/tasks/([a-f0-9]{32})(/stop)?", path):
                dispatch = self.server.workspace.pc
                if self.command == "GET" and not match[2]:
                    self.json_response(dispatch.get(match[1]))
                    return
                if self.command == "POST" and match[2]:
                    self.json_response(dispatch.stop(match[1], self.read_payload()))
                    return

            if self.command == "POST" and (match := re.fullmatch(r"/api/details/([a-zA-Z]+)", path)):
                method = match[1]
                body = self.read_payload()
                workspace = self.server.workspace
                if method in TERMINAL_METHODS:
                    result = workspace.terminals.call(self.terminal_owner(), method, body)
                else:
                    result = workspace.chat_details(method, body)
                self.json_response(result)
                return
            if self.command == "GET":
                if match := re.fullmatch(r"/api/term/([0-9a-f]{32})", path):
                    self.server.workspace.terminals.stream(self.terminal_owner(), match[1], self)
                    return
                if path == "/api/state":
                    snapshot = self.server.workspace.snapshot
                    self.json_response(snapshot(compact=True) if url.query == "view=sync" else snapshot())
                    return
                if path == "/api/sync":
                    self.json_response(self.sync_changes(url.query))
                    return
                if match := re.fullmatch(r"/api/threads/([\w-]+)/updates", path):
                    after = re.fullmatch(r"after=([0-9]{1,9})", url.query)
                    if not after:
                        raise ApiError("Thread 同步需要有效的 after")
                    self.json_response(self.server.workspace.receive_thread(match[1], int(after[1])))
                    return
                history = re.fullmatch(r"/api/conversations/([\w-]+)/messages", path)
                if path == "/api/messages" or history:
                    conversation_id = history[1] if history else None
                    self.json_response(self.receive_messages(url.query, conversation_id))
                    return
                if not path.startswith("/api/"):
                    self.static_file(path)
                    return

            for method, pattern, action in VOTING_ROUTES:
                if self.command == method and (match := re.fullmatch(pattern, path)):
                    arguments = match.groups()
                    if method == "POST":
                        arguments = (*arguments, self.read_payload())
                    elif action == "get" and url.query:
                        cursor = re.fullmatch(r"after=([0-9]{1,12})", url.query)
                        if not cursor:
                            raise ApiError("需要有效的投票进度版本")
                        arguments = (*arguments, int(cursor[1]))
                    result = getattr(self.server.workspace.voting, action)(*arguments)
                    if action == "get" and url.query and not self.is_authenticated():
                        raise ApiError("需要登录", 401)
                    self.json_response(result)
                    return

            for method, pattern, action in proposals.ROUTES:
                if self.command == method and (match := re.fullmatch(pattern, path)):
                    payload = self.read_payload(100_000) if method == "POST" else None
                    if action == "get" and url.query:
                        revision = re.fullmatch(r"after=([0-9]{1,12})", url.query)
                        if not revision:
                            raise ApiError("需要有效的方案版本号 after")
                        payload = {"after": int(revision[1])}
                    result = getattr(self.server.workspace.proposals, action)(*match.groups(), payload)
                    self.json_response(result)
                    return

            for method, pattern, action in paths.ROUTES:
                if self.command == method and (match := re.fullmatch(pattern, path)):
                    payload = self.read_payload(300_000)
                    result = getattr(self.server.workspace.paths, action)(*match.groups(), payload)
                    self.json_response(result)
                    return

            for method, pattern, action in ROUTES:
                if self.command == method and (match := re.fullmatch(pattern, path)):
                    payload = self.read_payload(800_000 if action == "append_upload" else 100_000)
                    if action == "list_workflow_runs":
                        payload = self.workflow_run_query(url.query)
                    function = getattr(self.server.workspace, action)
                    arguments = match.groups()
                    if action not in {
                        "sandbox_overview", "sandbox_preview",
                        "promote", "direct", "delete_group", "delete_bot", "delete_workflow", "delete_thread",
                        "module_grant_status", "list_capabilities", "list_workflows", "get_workflow", "list_threads", "get_thread",
                        "list_models", "delete_model", "test_model",
                    }:
                        arguments = (*arguments, payload)
                    self.json_response(function(*arguments))
                    return
            raise ApiError("找不到此接口", 404)
        except (ApiError, VoteError) as error:
            self.json_response(error.payload(), error.status)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass
        except Exception as error:
            print(f"处理本机请求失败：{type(error).__name__}", file=sys.stderr)
            self.json_response({"error": "本地服务处理失败"}, 500)

    @staticmethod
    def workflow_run_query(query):
        try:
            params = parse_qs(query, keep_blank_values=True, strict_parsing=True, max_num_fields=3)
        except ValueError as error:
            raise ApiError("运行记录查询参数无效") from error
        if (set(params) - {"limit", "beforeStartedAt", "beforeId"}
                or any(len(values) != 1 for values in params.values())
                or not re.fullmatch(r"[0-9]{1,3}", params.get("limit", ["20"])[0])):
            raise ApiError("运行记录查询参数无效")
        payload = {"limit": int(params.get("limit", ["20"])[0])}
        if "beforeStartedAt" in params or "beforeId" in params:
            stamp = params.get("beforeStartedAt", [""])[0]
            key = params.get("beforeId", [""])[0]
            if not re.fullmatch(r"[0-9]{1,16}", stamp) or not re.fullmatch(r"[\w-]{1,150}", key):
                raise ApiError("运行记录游标无效")
            payload["before"] = {"startedAt": int(stamp), "id": key}
        return payload

    def sync_changes(self, query):
        try:
            params = parse_qs(query, keep_blank_values=True, max_num_fields=2)
        except ValueError as error:
            raise ApiError("同步查询参数无效") from error
        after = params.get("after", ["0"])
        version = params.get("state_version", [""])
        if (set(params) - {"after", "state_version"} or len(after) != 1 or len(version) != 1
                or not re.fullmatch(r"[0-9]{1,19}", after[0]) or int(after[0]) > 9_223_372_036_854_775_807
                or (version[0] and not re.fullmatch(r"[0-9a-f]{64}", version[0]))):
            raise ApiError("同步查询参数无效")
        return self.server.workspace.sync(int(after[0]), version[0])

    def receive_messages(self, query, conversation_id):
        try:
            params = parse_qs(query, keep_blank_values=True, max_num_fields=2)
        except ValueError as error:
            raise ApiError("消息查询参数无效") from error
        history = "before" in params and conversation_id is not None
        cursor_key = "before" if history else "after"
        cursor = params.get(cursor_key, ["0"])
        limit = params.get("limit", ["100"])
        if (set(params) - {cursor_key, "limit"} or len(cursor) != 1 or len(limit) != 1
                or not re.fullmatch(r"[0-9]{1,19}", cursor[0]) or not re.fullmatch(r"[0-9]{1,3}", limit[0])
                or int(cursor[0]) > 9_223_372_036_854_775_807 or not 1 <= int(limit[0]) <= 200):
            raise ApiError("消息查询需要有效的游标和 limit（1–200）")
        if history:
            return self.server.workspace.receive_history(conversation_id, int(cursor[0]), int(limit[0]))
        return self.server.workspace.receive(int(cursor[0]), int(limit[0]), conversation_id)

    def terminal_owner(self):
        if self.server.basic_auth is None:
            raise ApiError("终端需要开启服务登录认证", 403)
        credential = self.headers.get("Authorization")
        if not self.server.basic_auth.accepts(credential):
            credential = self.session_token()
        return sha256(credential.encode()).hexdigest()

    def is_authenticated(self):
        auth = self.server.basic_auth
        if auth is None:
            return True
        if auth.accepts(self.headers.get("Authorization")):
            return True
        return auth.accepts_session(self.session_token())

    def session_token(self):
        header = self.headers.get("Cookie", "")
        if not header:
            return None
        cookies = SimpleCookie()
        try:
            cookies.load(header)
        except CookieError:
            return None
        morsel = cookies.get(SESSION_COOKIE)
        return morsel.value if morsel is not None else None

    def login(self, *, form_submission=False):
        def failure(message, status):
            if form_submission:
                self.redirect_response(f"/login?error={status}")
                return
            raise ApiError(message, status)

        auth = self.server.basic_auth
        if auth is None:
            failure("当前部署未启用登录", 404)
            return
        payload = self.read_form_payload() if form_submission else self.read_payload()
        username = payload.get("username")
        password = payload.get("password")
        if not isinstance(username, str) or not isinstance(password, str):
            failure("请输入用户名和密码", 400)
            return
        username = username.strip()
        if not username or len(username) > 200 or not password or len(password) > 1000:
            failure("用户名或密码错误", 401)
            return
        if not auth.accepts_credentials(username, password):
            failure("用户名或密码错误", 401)
            return
        token, expires_at = auth.issue_session()
        cookie = self.session_cookie(token, expires_at)
        if form_submission:
            self.redirect_response("/", headers=[("Set-Cookie", cookie)])
        else:
            self.json_response({"ok": True}, headers=[("Set-Cookie", cookie)])

    def logout(self, *, redirect):
        cookie = self.session_cookie(None, 0)
        if redirect:
            self.redirect_response("/login", headers=[("Set-Cookie", cookie)])
        else:
            self.json_response({"ok": True}, headers=[("Set-Cookie", cookie)])

    def session_cookie(self, token, expires_at):
        if token is None:
            value = ""
            max_age = 0
            expires = "Thu, 01 Jan 1970 00:00:00 GMT"
        else:
            value = token
            max_age = SESSION_TTL_SECONDS
            expires = formatdate(expires_at, usegmt=True)
        secure = "; Secure" if self.request_is_secure() else ""
        return (
            f"{SESSION_COOKIE}={value}; Path=/; Max-Age={max_age}; Expires={expires}; "
            f"HttpOnly; SameSite=Strict{secure}"
        )

    def request_is_secure(self):
        forwarded = self.headers.get("X-Forwarded-Proto", "").split(",", 1)[0].strip().lower()
        if forwarded == "https" or self.headers.get("X-Forwarded-Ssl", "").lower() == "on":
            return True
        host = self.headers.get("Host", "").strip().lower().rstrip(".")
        return host not in self.server.access_policy.local_hosts

    def check_request_boundary(self, *, allow_null_origin=False):
        try:
            self.server.access_policy.check(
                self.headers.get("Host", ""),
                self.headers.get("Origin"),
                self.headers.get("Sec-Fetch-Site"),
                allow_null_origin=allow_null_origin,
            )
        except PermissionError as error:
            raise ApiError(str(error), 403) from error

    def read_form_payload(self):
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError as error:
            raise ApiError("请求长度无效") from error
        if length <= 0 or length > 100_000:
            raise ApiError("请求内容无效", 413)
        if self.headers.get_content_type() != "application/x-www-form-urlencoded":
            raise ApiError("登录表单格式无效", 415)
        try:
            body = self.rfile.read(length).decode("utf-8")
            values = parse_qs(body, keep_blank_values=True, strict_parsing=True, max_num_fields=8)
        except (ValueError, UnicodeError) as error:
            raise ApiError("登录表单无法解析", 400) from error
        if set(values) - {"username", "password"} or any(len(items) != 1 for items in values.values()):
            raise ApiError("登录表单字段无效", 400)
        return {key: items[0] for key, items in values.items()}

    def read_payload(self, max_bytes=100_000):
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError as error:
            raise ApiError("请求长度无效") from error
        if length < 0 or length > max_bytes:
            raise ApiError("请求体超出限制", 413)
        if not length:
            return {}
        if self.headers.get_content_type() != "application/json":
            raise ApiError("请求内容应为 JSON", 415)
        try:
            payload = json.loads(self.rfile.read(length))
        except (ValueError, UnicodeError) as error:
            raise ApiError("请求内容无法解析") from error
        if not isinstance(payload, dict):
            raise ApiError("请求应包含一个 JSON 对象")
        return payload

    def static_file(self, path):
        root = self.server.frontend
        if root is None:
            raise ApiError("前端尚未打包，API 可从 /api/state 使用", 404)
        root = root.resolve()
        target = (root / unquote(path).lstrip("/")).resolve()
        if not target.is_relative_to(root):
            raise ApiError("找不到页面", 404)
        if target.is_dir():
            target = target / "index.html"
        if not target.is_file():
            raise ApiError("找不到页面", 404)
        mime_type, _ = mimetypes.guess_type(target.name)
        asset = target.relative_to(root).parts[0] == "assets" and FINGERPRINTED_ASSET.fullmatch(target.name)
        cache_control = "private, max-age=31536000, immutable" if asset else "no-store"
        headers = []
        body = None
        if asset and target.suffix in COMPRESSIBLE_ASSETS:
            file_info = target.stat()
            if 1024 <= file_info.st_size <= 8 * 1024 * 1024:
                headers.append(("Vary", "Accept-Encoding"))
                if accepts_gzip(self.headers.get("Accept-Encoding", "")):
                    compressed = gzip_asset(target, file_info.st_mtime_ns, file_info.st_size)
                    if len(compressed) < file_info.st_size:
                        body = compressed
                        headers.append(("Content-Encoding", "gzip"))
        if body is None:
            body = target.read_bytes()
        self.response(body, mime_type or "application/octet-stream", headers=headers, cache_control=cache_control)

    def json_response(self, data, status=200, headers=()):
        self.response(
            json.dumps(data, ensure_ascii=False).encode("utf-8"),
            "application/json; charset=utf-8",
            status,
            headers,
        )

    def redirect_response(self, location, status=303, headers=()):
        body = f'<!doctype html><meta charset="utf-8"><a href="{location}">继续</a>'.encode("utf-8")
        self.response(body, "text/html; charset=utf-8", status, [("Location", location), *headers])

    def response(self, body, content_type, status=200, headers=(), *, cache_control="no-store"):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", cache_control)
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("X-Frame-Options", "SAMEORIGIN")
        for name, value in headers:
            self.send_header(name, value)
        self.end_headers()
        self.wfile.write(body)


def default_frontend():
    bundled = getattr(sys, "_MEIPASS", None)
    if bundled:
        return Path(bundled) / "frontend"
    source = Path(__file__).resolve().parent.parent / "frontend"
    return source / "dist" if (source / "dist" / "index.html").is_file() else source


def environment_list(name):
    return [item.strip() for item in os.environ.get(name, "").split(",") if item.strip()]


def main():
    if getattr(sys, "frozen", False):
        local_data = Path(os.environ.get("LOCALAPPDATA", Path.home())) / "CodyncInteractionPrototype"
    else:
        local_data = Path(__file__).resolve().parent.parent / ".local"
    parser = argparse.ArgumentParser(description="Codync 本机交互原型")
    parser.add_argument("--host", default=os.environ.get("IM_ASSISTANT_HOST", "127.0.0.1"))
    parser.add_argument("--port", type=int, default=int(os.environ.get("IM_ASSISTANT_PORT", "19422")))
    parser.add_argument("--database", type=Path, default=local_data / "workspace.sqlite")
    parser.add_argument("--models", type=Path, default=local_data / "models.json")
    parser.add_argument("--frontend", type=Path, default=default_frontend())
    parser.add_argument("--auth-file", type=Path, default=None)
    parser.add_argument("--allowed-host", action="append", default=[])
    parser.add_argument("--allowed-origin", action="append", default=[])
    parser.add_argument("--allow-cloudflare-quick-tunnel", action="store_true")
    parser.add_argument("--no-browser", action="store_true")
    args = parser.parse_args()

    auth_file = args.auth_file or (
        Path(os.environ["IM_ASSISTANT_AUTH_FILE"]) if os.environ.get("IM_ASSISTANT_AUTH_FILE") else None
    )
    allowed_hosts = [*environment_list("IM_ASSISTANT_ALLOWED_HOSTS"), *args.allowed_host]
    allowed_origins = [*environment_list("IM_ASSISTANT_ALLOWED_ORIGINS"), *args.allowed_origin]
    allow_quick_tunnel = args.allow_cloudflare_quick_tunnel or os.environ.get(
        "IM_ASSISTANT_ALLOW_CLOUDFLARE_QUICK_TUNNEL"
    ) == "1"
    if (allowed_hosts or allowed_origins or allow_quick_tunnel) and auth_file is None:
        parser.exit(1, "公网入口必须通过 --auth-file 或 IM_ASSISTANT_AUTH_FILE 配置访问认证。\n")
    try:
        basic_auth = BasicAuth.from_file(auth_file) if auth_file is not None else None
    except SecurityConfigurationError as error:
        parser.exit(1, f"访问认证配置失败：{error}\n")

    models = Models(args.models)
    frontend = args.frontend.resolve() if (args.frontend / "index.html").is_file() else None
    workspace = Workspace(args.database, models)
    try:
        server = LocalServer(
            args.port,
            workspace,
            frontend,
            host=args.host,
            basic_auth=basic_auth,
            allowed_hosts=allowed_hosts,
            allowed_origins=allowed_origins,
            allow_cloudflare_quick_tunnel=allow_quick_tunnel,
        )
    except OSError as error:
        parser.exit(1, f"无法监听 {args.host}:{args.port}：{error.strerror or error}\n")
    with server:
        address = f"http://{args.host}:{server.server_port}/"
        print(f"Codync 交互原型已启动 {address}", flush=True)
        print("模型、Threads、工作流与 Bot 文件沙盒已启用。关闭此窗口可结束服务。", flush=True)
        if frontend and not args.no_browser:
            webbrowser.open(address)
        workspace.paths.recover()
        workspace.research.recover()
        workspace.sandbox_flow.recover()
        workspace.voting.start()
        workspace.proposals.start()
        workspace.chapters.start()
        workspace.paths.plugins.start()
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass
        finally:
            workspace.paths.plugins.closed.set()
            workspace.voting.close()
            workspace.proposals.close()
            workspace.chapters.close()


if __name__ == "__main__":
    if sys.argv[1:] == ["--plugin-worker"]:
        plugin_worker.main()
    else:
        main()
