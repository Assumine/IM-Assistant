"""Persisted, permission-checked dispatch for paired PC workers."""
import json
import os
import re
from hmac import compare_digest
from time import monotonic
from uuid import uuid4

from api_fields import ApiError, find, now, text_field
from pc_browser import BROWSER_ACTIONS, fields as browser_fields
from pc_operations import ACTIONS, operation


LIVE = {"pending_approval", "waiting_device", "working"}
OUTCOMES = {"completed", "failed", "stopped", "verification_required"}
ID = re.compile(r"[a-f0-9]{32}")


class PCDispatch:
    def __init__(self, workspace):
        self.ws = workspace
        self.config = workspace.database.parent / "pc-devices.json"
        self.seen = {}

    def devices(self):
        try:
            rows = json.loads(self.config.read_text(encoding="utf-8-sig"))
        except (OSError, ValueError):
            return {}
        if not isinstance(rows, dict):
            return {}
        return {key: row for key, row in rows.items()
                if re.fullmatch(r"[A-Za-z0-9_-]{1,64}", key) and key != "sandbox"
                and isinstance(row, dict) and row.get("capability") in ("read", "write")
                and isinstance(row.get("name"), str) and row["name"].strip()
                and isinstance(row.get("tokenEnv"), str) and row["tokenEnv"]}

    def public(self):
        current = monotonic()
        return [{"id": key, "name": row["name"], "capability": row["capability"],
                 "online": current - self.seen.get(key, float("-inf")) <= 20,
                 "dispatch": True} for key, row in self.devices().items()]

    def authenticate(self, device, authorization):
        devices = self.devices()
        config = devices.get(device)
        secret = os.getenv(config["tokenEnv"]) if config else None
        if not secret or not compare_digest(authorization.encode(), ("Bearer " + secret).encode()):
            raise ApiError("设备凭据无效", 401)
        if any(other != device and os.getenv(row["tokenEnv"]) == secret for other, row in devices.items()):
            raise ApiError("每台执行机必须使用独立凭据", 401)

    def check(self, data, task):
        bot = next((b for b in data["bots"] if b["id"] == task["bot_id"]), None)
        room = next((c for c in data["conversations"] if c["id"] == task["conversation_id"]), None)
        device = self.devices().get(task["device_id"])
        if not bot or not room or bot["id"] not in self.ws.member_ids(data, room):
            raise ApiError("Bot 已不在该会话中", 409)
        if not device or bot.get("device_id") != task["device_id"]:
            raise ApiError("Bot 的执行机绑定已变更", 409)
        action = task["action"]
        if action in BROWSER_ACTIONS:
            domains = device.get("browserDomains")
            if not isinstance(domains, list) or task["path"] not in domains:
                raise ApiError("该 PC 未授权这个 TabBridge 域名", 403)
        if action in {"draft", "browser_click", "browser_fill"} and device["capability"] != "write":
            raise ApiError("执行机权限为只读", 403)
        return bot

    @staticmethod
    def allowed(task, mode):
        if task["action"] in BROWSER_ACTIONS:
            return task["approved"]
        return task["approved"] or mode == "full" or (mode == "auto" and task["action"] != "draft")

    def advance(self, data, task):
        try:
            bot = self.check(data, task)
        except ApiError as error:
            task.update(status="denied", result=str(error), updatedAt=now())
            return
        mode = bot.get("approval_mode", "ask")
        approved = self.allowed(task, mode)
        task.update(approval_mode=mode, status="waiting_device" if approved else "pending_approval",
                    result="等待指定 PC 领取任务。" if approved else "等待群主批准。",
                    updatedAt=now())

    def create(self, payload, *, actor=None, conversation=None, message=None):
        action = payload.get("action")
        if isinstance(action, str) and action in BROWSER_ACTIONS:
            path, target, content = browser_fields(payload)
        else:
            action, path, content = operation(payload)
            target = None
        with self.ws.state(write=True) as (db, data):
            room = find(data["conversations"], conversation or payload.get("conversation_id"), "会话")
            bot = find(data["bots"], actor["id"] if actor else payload.get("bot_id"), "Bot")
            device = bot.get("device_id")
            source_id = message if actor else payload.get("message_id")
            source = self.ws.linked_message(db, room["id"], source_id)
            if actor and (not source or source["role"] != "user"
                          or bot["model_id"] != actor["model_id"] or not self.ws.chat_features(bot)):
                raise ApiError("当前消息或 Bot 配置已变更", 403)
            task = {"id": uuid4().hex, "execution": "pc", "conversation_id": room["id"],
                    "bot_id": bot["id"], "device_id": device, "requested_device_id": device,
                    "action": action, "path": path, "target": target, "content": content, "message_id": source_id,
                    "approved": False, "created_at": now()}
            self.check(data, task)
            if source_id:
                keys = ("execution", "conversation_id", "bot_id", "device_id",
                        "action", "path", "target", "content", "message_id")
                for previous in data["tasks"]:
                    if all(previous.get(key) == task[key] for key in keys):
                        return previous
            self.advance(data, task)
            data["tasks"].append(task)
            return task

    def get(self, task_id):
        with self.ws.state() as (_, data):
            return {key: value for key, value in self.task(data, task_id).items() if key != "worker"}

    @staticmethod
    def task(data, task_id):
        task = find(data["tasks"], task_id, "任务")
        if task.get("execution") != "pc":
            raise ApiError("找不到 PC 任务", 404)
        return task

    def stop(self, task_id, payload=None):
        with self.ws.state(write=True) as (db, data):
            return self.stop_in(db, data, self.task(data, task_id))

    def stop_in(self, db, data, task):
        if task["status"] in LIVE:
            if task.get("startedAt"):
                task.update(cancel_requested=True, result="已请求停止，等待 PC 回传实际执行结果。", updatedAt=now())
            else:
                self.finish(db, data, task, "stopped", "任务已停止，未开始执行。")
        return task

    def finish(self, db, data, task, status, result):
        task.update(status=status, result=result, updatedAt=now())
        if any(c["id"] == task["conversation_id"] for c in data["conversations"]):
            source = task["message_id"]
            if source and not db.execute("SELECT 1 FROM messages WHERE id=?", (source,)).fetchone():
                source = None
            labels = {"completed": "完成", "failed": "失败", "stopped": "已停止",
                      "verification_required": "待核验"}
            device = self.devices().get(task["device_id"], {}).get("name", task["device_id"])
            self.ws.append(db, task["conversation_id"], "system",
                           f"PC 任务{labels[status]} · {device} · {task['path']}\n{result}",
                           reply_to=source)

    def poll(self, device, worker):
        self.seen[device] = monotonic()

        def eligible(data):
            for task in data["tasks"]:
                if task.get("execution") != "pc" or task["device_id"] != device:
                    continue
                if task["status"] == "working" and task["worker"] == worker:
                    return task
            return next((t for t in data["tasks"] if t.get("execution") == "pc"
                         and t["device_id"] == device and t["status"] == "waiting_device"), None)

        with self.ws.state() as (_, data):
            if not eligible(data):
                return {"job": None}
        with self.ws.state(write=True) as (_, data):
            task = eligible(data)
            config = self.devices().get(device)
            if not task or not config:
                return {"job": None}
            if task["status"] == "waiting_device":
                self.advance(data, task)
                if task["status"] != "waiting_device":
                    return {"job": None}
                task.update(status="working", worker=worker, result="PC 已领取，等待执行回执。",
                            updatedAt=now())
            job = {field: task[field] for field in ("id", "bot_id", "action", "path", "content")}
            if task["action"] in BROWSER_ACTIONS:
                job["target"] = task["target"]
            return {"job": job, "capability": config["capability"]}

    def exchange(self, device, command, payload):
        worker = payload.get("worker")
        if not isinstance(worker, str) or not ID.fullmatch(worker):
            raise ApiError("执行端日志编号无效")
        if command == "poll":
            return self.poll(device, worker)
        with self.ws.state(write=True) as (db, data):
            task = self.task(data, payload.get("id"))
            if task["device_id"] != device or task.get("worker") != worker:
                raise ApiError("任务未分配给该执行端", 403)
            if command == "start":
                return {"start": self.start(db, data, task)}
            status = payload.get("status")
            if not isinstance(status, str) or status not in OUTCOMES:
                raise ApiError("执行结果状态无效")
            result = text_field(payload.get("result"), "执行结果", 3500)
            if task["status"] not in LIVE:
                return {"status": task["status"]}
            if task["status"] != "working" or not task.get("startedAt"):
                raise ApiError("任务没有获准执行", 409)
            if task.get("cancel_requested"):
                result = "停止请求到达时任务已开始。PC 回执如下。\n" + result
            self.finish(db, data, task, status, result)
            return {"status": status}

    def start(self, db, data, task):
        if task["status"] != "working" or task.get("cancel_requested"):
            return False
        try:
            bot = self.check(data, task)
            mode = bot.get("approval_mode", "ask")
            if not self.allowed(task, mode):
                raise ApiError("该任务需要群主批准", 403)
        except ApiError as error:
            if task.get("startedAt"):
                self.finish(db, data, task, "verification_required", "权限已变更，执行结果待核验。")
            else:
                self.finish(db, data, task, "stopped", str(error))
            return False
        task.setdefault("startedAt", now())
        return True
