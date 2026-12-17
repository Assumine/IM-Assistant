"""Operator-only relay to a configured Codync execution PC, never a local shell."""
import base64
import json
import os
import re
from contextlib import contextmanager
from dataclasses import dataclass
from hashlib import sha256
from http.client import HTTPConnection, HTTPException
from threading import RLock
from uuid import uuid4

from api_fields import ApiError, find, text_field

METHODS = {"botTerminal", "termInput", "termResize", "termClose", "botTerminalClose"}


@dataclass(frozen=True)
class Binding:
    device: str
    bot_id: str
    target: str
    remote: str
    port: int
    computer: str
    secret_env: str


@dataclass(frozen=True)
class Terminal:
    owner: str
    tab: str
    binding: Binding
    remote_id: str


def required():
    return ApiError("请先在 Bot 配置中绑定执行机并连接设备。", 409, code="device_required")


def size(body):
    dims = {key: body.get(key) for key in ("cols", "rows")}
    if any(type(v) is not int or not 1 <= v <= 1000 for v in dims.values()):
        raise ApiError("终端尺寸无效")
    return dims


class DeviceTerminals:
    def __init__(self, workspace):
        self.ws = workspace
        self.lock = RLock()
        self.sessions = {}
        # This file is operator-managed. Browser and model requests cannot supply a URL or token.
        self.config = workspace.database.parent / "terminal-devices.json"

    def devices(self):
        if not self.config.is_file():
            return {}
        try:
            value = json.loads(self.config.read_text(encoding="utf-8-sig"))
            if not isinstance(value, dict):
                return {}
            return {k: v for k, v in value.items() if k != "sandbox" and re.fullmatch(r"[\w-]{1,100}", k)
                    and isinstance(v, dict) and v.get("terminal") is True and isinstance(v.get("bindings"), dict)
                    and type(v.get("port")) is int and 1 <= v["port"] <= 65535
                    and all(isinstance(v.get(f), str) and v[f] for f in ("computerId", "tokenEnv", "name"))}
        except (OSError, ValueError):
            return {}

    def public(self, data):
        existing = {row["id"] for row in data["devices"]}
        return [{"id": key, "name": config["name"], "online": bool(os.getenv(config["tokenEnv"])),
                 "capability": "execute"} for key, config in self.devices().items() if key not in existing]

    def resolve(self, target):
        with self.ws.state() as (_, data):
            if target.startswith("direct:"):
                bot_id = target[7:]
            elif target.startswith("group:"):
                raise required()
            else:
                bot_id = self.ws.find_thread(data, target.removeprefix("thread:"))["bot_id"]
            bot = find(data["bots"], bot_id, "Bot")
            device = bot.get("device_id")
            if not device or device == "sandbox":
                raise required()
            dispatch_device = self.ws.pc.devices().get(device)
            if dispatch_device and dispatch_device["capability"] != "write":
                raise ApiError("执行机为只读，终端不可用。", 403, code="device_unavailable")
            row = next((d for d in data["devices"] if d["id"] == device), None)
            if row and (not row.get("online") or row.get("capability") not in ("write", "execute")):
                raise ApiError("执行机离线或没有终端执行权限。", 403, code="device_unavailable")
        cfg = self.devices().get(device)
        remote = cfg and cfg["bindings"].get(target)
        if not isinstance(remote, str) or not remote:
            raise required()
        return Binding(device, bot_id, target, remote, cfg["port"], cfg["computerId"], cfg["tokenEnv"])

    def revoke(self, bot_id):
        with self.lock:
            for key, session in list(self.sessions.items()):
                if session.binding.bot_id == bot_id:
                    del self.sessions[key]

    @contextmanager
    def request(self, binding, path, data=None):
        # Only loopback ports forwarded to explicitly paired PCs are accepted.
        secret = os.getenv(binding.secret_env)
        if not secret:
            raise ApiError("执行机未连接，请检查设备配对。", 409, code="device_unavailable")
        conn = HTTPConnection("127.0.0.1", binding.port, timeout=25 if path.startswith("/term/") else 5)
        try:
            headers = {"Authorization": "Bearer " + secret, "Content-Type": "application/json"}
            conn.request("GET" if data is None else "POST", path, None if data is None else json.dumps(data),
                         headers if path != "/health" else {})
            response = conn.getresponse()
            if response.status != 200:
                raise ApiError("执行机拒绝连接或终端已关闭。", 404 if response.status == 404 else 502)
            yield response
        except (OSError, ValueError, HTTPException) as exc:
            raise ApiError("执行机连接中断，请重新连接设备。", 503, code="device_unavailable") from exc
        finally:
            conn.close()

    def rpc(self, binding, method, body):
        with self.request(binding, "/api/" + method, body) as response:
            result = json.loads(response.read(65536))
            if not isinstance(result, dict):
                raise ApiError("执行机响应异常", 502)
            return result

    def lookup(self, owner, key):
        with self.lock:
            session = self.sessions.get(key)
        if not session or session.owner != owner:
            raise ApiError("终端已关闭，请重新连接设备。", 404)
        try:
            if self.resolve(session.binding.target) != session.binding:
                raise ApiError("执行机绑定已变更，请重新连接。", 409)
        except ApiError:
            with self.lock:
                self.sessions.pop(key, None)
            raise
        return session

    def call(self, owner, method, body):
        if method not in METHODS:
            raise ApiError("未知终端操作", 404)
        if method in {"botTerminal", "botTerminalClose"}:
            tab = text_field(body.get("tab"), "终端标签", 150)
            if method == "botTerminalClose":
                with self.lock:
                    keys = [k for k, s in self.sessions.items() if s.owner == owner and s.tab == tab]
                for key in keys:
                    try:
                        self.call(owner, "termClose", {"term": key})
                    except ApiError:
                        with self.lock:
                            self.sessions.pop(key, None)
                return {}
            target = text_field(body.get("botId"), "Bot", 150)
            binding = self.resolve(target)
            with self.request(binding, "/health") as response:
                health = json.loads(response.read(65536))
                if not isinstance(health, dict) or health.get("computerId") != binding.computer:
                    raise ApiError("执行机身份与绑定记录不符。", 403)
            tag = sha256(json.dumps([owner, target, tab]).encode()).hexdigest()
            result = self.rpc(binding, method, {"botId": binding.remote, "tab": tag, **size(body)})
            term = result.get("term")
            if not isinstance(term, str) or not re.fullmatch(r"[\w-]{1,128}", term):
                raise ApiError("执行机未返回有效的终端编号", 502)
            session = Terminal(owner, tab, binding, term)
            with self.lock:
                for key, previous in list(self.sessions.items()):
                    if previous == session:
                        return {"term": key}
                    if (previous.owner, previous.tab, previous.binding.target) == (owner, tab, target):
                        del self.sessions[key]
                key = uuid4().hex
                self.sessions[key] = session
            return {"term": key}
        key = text_field(body.get("term"), "终端", 128)
        session = self.lookup(owner, key)
        args = {"term": session.remote_id}
        if method == "termInput":
            args["data"] = text_field(body.get("data"), "终端输入", 90000)
            try:
                base64.b64decode(args["data"], validate=True)
            except ValueError:
                raise ApiError("终端输入格式无效") from None
        elif method == "termResize":
            args.update(size(body))
        elif method == "termClose":
            with self.lock:
                self.sessions.pop(key, None)
        return self.rpc(session.binding, method, args)

    def stream(self, owner, key, handler):
        session = self.lookup(owner, key)
        with self.request(session.binding, "/term/" + session.remote_id) as response:
            handler.send_response(200)
            handler.send_header("Content-Type", "application/x-ndjson; charset=utf-8")
            handler.send_header("Cache-Control", "no-store")
            handler.send_header("X-Accel-Buffering", "no")
            handler.send_header("Connection", "close")
            handler.end_headers()
            handler.close_connection = True
            try:
                while line := response.readline(512 * 1024):
                    if not handler.is_authenticated() or self.lookup(owner, key) != session:
                        break
                    if line.startswith(b":"):
                        handler.wfile.write(b"\n")
                    if not line.startswith(b"data:"):
                        continue
                    event = json.loads(line[5:])
                    if not isinstance(event, dict) or event.get("type") not in ("output", "exit"):
                        continue
                    handler.wfile.write(json.dumps(event).encode() + b"\n")
                    if event["type"] == "exit":
                        with self.lock:
                            self.sessions.pop(key, None)
                        return
            except (OSError, ApiError, ValueError, HTTPException):
                return
