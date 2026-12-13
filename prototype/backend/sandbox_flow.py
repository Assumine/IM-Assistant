"""Durable file approval handoffs. Only the current tool call is suspended."""
import json
from dataclasses import dataclass
from datetime import datetime, timezone
from threading import Thread
from uuid import uuid4

import sandbox_review
from api_fields import ApiError, find, now
from models import ModelError, ModelInterrupted, ToolExecutor
from sandbox import SANDBOX_TOOL


MAX_FRAME = 1024 * 1024


class SandboxHandoff(ModelInterrupted):
    def __init__(self, notice):
        super().__init__("文件操作等待审批")
        self.notice = notice


@dataclass(frozen=True)
class Source:
    kind: str
    target: str
    entry: str
    frame: dict | None
    activity: str | None = None
    resuming: str | None = None

    @property
    def origin(self):
        return self.kind, self.target, self.entry


@dataclass(frozen=True)
class Turn:
    key: str
    bot: str
    generation: int
    kind: str
    target: str
    entry: str
    notice: str
    phase: str
    provider: str | None

    def source(self, frame=None):
        # The thread's most recent entry is the notice we created, not the initial user text.
        entry = self.notice if self.kind == "thread" else self.entry
        return Source(self.kind, self.target, entry, frame, resuming=self.key)


class SandboxFlow:
    """All transitions other than model I/O run inside the caller's workspace transaction."""

    def __init__(self, workspace):
        self.ws = workspace

    @staticmethod
    def install(db):
        # The frame contains private conversation and tool data. It is never part of the
        # workspace snapshot, the review payload or the long-lived operations history.
        db.execute("""CREATE TABLE IF NOT EXISTS sandbox_turns (
            request_id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, generation INTEGER NOT NULL,
            kind TEXT NOT NULL, target TEXT NOT NULL, entry TEXT NOT NULL, notice TEXT NOT NULL,
            phase TEXT NOT NULL, provider TEXT, frame TEXT)""")

    @staticmethod
    def turns(db, key=None):
        sql = "SELECT request_id,bot_id,generation,kind,target,entry,notice,phase,provider FROM sandbox_turns"
        rows = db.execute(sql + " WHERE request_id=?", (key,)) if key else db.execute(sql)
        return [Turn(*row) for row in rows]

    @staticmethod
    def origin(db, key):
        return db.execute("SELECT kind,target,entry FROM sandbox_turns WHERE request_id=?", (key,)).fetchone()

    def _chat_valid(self, db, data, source, bot_id):
        chat = next((item for item in data["conversations"] if item["id"] == source.target), None)
        if not chat or bot_id not in self.ws.member_ids(data, chat):
            return False
        cursor = data.get("botMemoryCursors", {}).get(bot_id, 0)
        return bool(db.execute("""SELECT 1 FROM messages WHERE id=? AND conversation_id=?
                               AND role='user' AND sequence>?""", (source.entry, source.target, cursor)).fetchone())

    def description(self, db, data, key):
        turns = self.turns(db, key)
        if not turns:
            return None
        turn = turns[0]
        if turn.kind == "chat":
            title = find(data["conversations"], turn.target, "会话").get("name")
        elif turn.kind == "thread":
            title = self.target(data, turn).get("threadTitle")
        else:
            title = self.target(data, turn)["steps"][-1]["title"]
        return {"kind": turn.kind, "title": (title or "")[:100]}

    @staticmethod
    def target(data, source):
        items = data.get("tasks" if source.kind == "thread" else "workflowRuns", [])
        return next((item for item in items if item["id"] == source.target), None)

    def require_source(self, db, data, source, bot_id):
        if source.resuming:
            active = self.turns(db, source.resuming)
            if not active or active[0].phase != "running" or active[0].bot != bot_id or (
                    active[0].source().origin != source.origin):
                raise ModelInterrupted("原审批任务已结束")
        if source.kind == "chat":
            valid = (self._chat_valid(db, data, source, bot_id)
                     and not self.ws.activity_stopped(source.activity, bot_id))
        else:
            self.ws.require_module_grant(data, source.kind + "s")
            target = self.target(data, source)
            if source.kind == "thread":
                valid = (target and target["status"] == "working" and target["bot_id"] == bot_id
                         and target["threadMessages"][-1]["id"] == source.entry)
            else:
                valid = (source.kind == "workflow" and target and target["status"] == "running"
                         and target["steps"][-1]["id"] == source.entry and not target.get("researchTaskId"))
        if not valid:
            raise ModelInterrupted("来源已停止或已更换步骤")

    def park(self, db, data, source, review, key):
        frame = json.dumps(source.frame, ensure_ascii=False, separators=(",", ":")) if source.frame else None
        if frame and len(frame.encode()) > MAX_FRAME:
            raise ApiError("本轮工具记录超过 1 MiB，无法安全保存审批进度，操作未执行", 413)
        if source.resuming:
            previous = self.turns(db, source.resuming)[0]
            self.notice(db, data, previous, "文件操作已执行")
            self.forget(db, previous)
        message = "文件操作等待审批"
        pending = None
        notice = uuid4().hex
        if source.kind == "chat":
            message = find(data["bots"], review.bot_id, "Bot")["name"] + " · " + message
            pending = self.ws.append(db, source.target, "system", message, review.bot_id, source.entry,
                                     reply_visible=False, sandbox_request=key)
            notice = pending["id"]
        else:
            target = self.target(data, source)
            if source.kind == "thread":
                target.update(status="pending_approval", sandboxRequest=key, result=message, updatedAt=now())
                target["threadMessages"].append({"id": notice, "role": "system", "text": message, "sandboxEvent": True,
                                                 "sandboxRequest": key, "createdAt": now()})
            else:
                target["steps"][-1].update(status="approval", sandboxRequest=key, fileReview=True, output=message)
                self.ws._set_run_status(data, target, "approval")
        db.execute("""INSERT INTO sandbox_turns
                      (request_id,bot_id,generation,kind,target,entry,notice,phase,provider,frame)
                      VALUES (?,?,?,?,?,?,?,'paused',?,?)""",
                   (key, review.bot_id, review.generation, *source.origin, notice,
                    source.frame["provider"] if source.frame else None, frame))
        return pending

    def notice(self, db, data, turn, text):
        if turn.kind == "chat":
            row = db.execute("""SELECT payload FROM messages WHERE id=? AND conversation_id=?
                              AND role='system' AND bot_id=? AND reply_to=?""",
                             (turn.notice, turn.target, turn.bot, turn.entry)).fetchone()
            if row:
                item = json.loads(row[0])
                item.pop("sandboxRequest", None)
                name = next((bot["name"] for bot in data["bots"] if bot["id"] == turn.bot), None)
                item["text"] = f"{name} · {text}" if name else text
                db.execute("UPDATE messages SET payload=? WHERE id=?", (json.dumps(item, ensure_ascii=False), turn.notice))
        if turn.kind == "thread":
            task = self.target(data, turn)
            if task:
                if task.get("sandboxRequest") == turn.key:
                    task.pop("sandboxRequest")
                for index, item in enumerate(reversed(task["threadMessages"])):
                    if item["id"] == turn.notice:
                        item.pop("sandboxRequest", None)
                        item["text"] = text
                        task["sandboxNotice"] = {"index": len(task["threadMessages"]) - 1 - index, "text": text}
                        break

    @staticmethod
    def forget(db, turn):
        db.execute("DELETE FROM sandbox_turns WHERE request_id=?", (turn.key,))

    def attached(self, db, data, turn):
        if turn.kind == "chat":
            return self._chat_valid(db, data, turn, turn.bot)
        target = self.target(data, turn)
        if not target:
            return False
        paused = turn.phase == "paused"
        if turn.kind == "thread":
            return (target["status"] == ("pending_approval" if paused else "working")
                    and target["bot_id"] == turn.bot and target["threadMessages"][-1]["id"] == turn.notice
                    and (not paused or target.get("sandboxRequest") == turn.key))
        step = target["steps"][-1]
        return (target["status"] == ("approval" if paused else "running") and step["id"] == turn.entry
                and (not paused or step.get("sandboxRequest") == turn.key))

    def sync(self, db, data):
        """Reconcile expiry, revoked grants, deletion and stops without a polling loop."""
        turns = self.turns(db)
        if not turns:
            return
        active = set(self.ws.sandbox.pending_ids(db))
        bots = {bot["id"]: bot for bot in data["bots"]}
        for turn in turns:
            attached = self.attached(db, data, turn)
            bot = bots.get(turn.bot)
            authorized = (bot and bot.get("sandbox_generation", 0) == turn.generation
                          and "sandbox.exec" in self.ws.effective_capabilities(bot)
                          and (not turn.provider or self.ws.models.matches_provider(bot.get("model_id"), turn.provider))
                          and (not bot.get("sandbox_reviewers") or sandbox_review.valid(self.ws.models.public(), bot))
                          and (turn.kind == "chat" or self.ws._module_grants(data)[turn.kind+"s"]["granted"]))
            pending = turn.phase == "paused"
            if attached and authorized and (not pending or turn.key in active):
                continue
            if turn.key in active:
                self.ws.sandbox.cancel(db, turn.key)
            self.forget(db, turn)
            reason = "文件申请已失效，未执行" if pending else "文件操作已执行，后续处理已停止"
            if attached:
                self.finish(db, data, turn, reason, error=True)
            else:
                self.notice(db, data, turn, reason)

    def finish(self, db, data, turn, message, *, error=False, answer=False):
        self.notice(db, data, turn, "文件操作已执行" if answer else message)
        if turn.kind == "chat":
            if answer and message.strip().casefold() not in ("[no_reply]", "no_reply", "[no reply]"):
                self.ws.append(db, turn.target, "bot", message, turn.bot, turn.entry, reply_visible=True)
            return
        target = self.target(data, turn)
        if turn.kind == "thread":
            if answer:
                target["threadMessages"].append({"id": uuid4().hex, "role": "assistant",
                                                 "text": message, "createdAt": now()})
            target.update(status="failed" if error else "completed", result=message, endedAt=now(), updatedAt=now())
            return
        step = target["steps"][-1]
        step.pop("sandboxRequest", None)
        step.update(status="failed" if error else "done", output=message, error=message if error else None,
                    endedAt=int(datetime.now(timezone.utc).timestamp() * 1000))
        if error:
            self.ws._set_run_status(data, target, "failed", message)
            return
        self.ws.require_module_grant(data, "workflows")
        plan = self.ws._workflow_plan(target["graph"], target.get("fromNodeId"))
        following = self.ws._advance_workflow(data, target, plan)
        if following:
            return target["id"], following, plan

    def decide(self, key, payload):
        following = None
        resume = False
        with self.ws.state(write=True) as (db, data):
            result = self.ws.sandbox.decide(db, data, key, payload)
            turns = self.turns(db, key)
            if not turns:
                return result
            turn = turns[0]
            if turn.phase != "paused" or not self.attached(db, data, turn):
                raise ApiError("原任务已停止", 409)
            approved = result["status"] == "executed"
            resume = approved and db.execute("""UPDATE sandbox_turns SET phase='ready'
                WHERE request_id=? AND frame IS NOT NULL""", (key,)).rowcount == 1
            if not resume:
                self.forget(db, turn)
                text = "文件操作已批准并执行" if approved else "文件操作已拒绝"
                following = self.finish(db, data, turn, text, error=not approved)
            else:
                text = "文件操作已执行，继续处理"
                self.notice(db, data, turn, text)
                if turn.kind == "thread":
                    self.target(data, turn).update(status="working", result=text, updatedAt=now())
                if turn.kind == "workflow":
                    run = self.target(data, turn)
                    step = run["steps"][-1]
                    step.pop("sandboxRequest", None)
                    step.update(status="running", output=text)
                    self.ws._set_run_status(data, run, "running")
                result["continuation"] = "queued"
        if following:
            self.ws._start_workflow_execution(*following)
        if resume and self.start(key) is False:
            result["continuation"] = "failed"
        return result

    def start(self, key):
        try:
            Thread(target=self.run, args=(key,), name=f"file-resume-{key[:8]}", daemon=True).start()
        except RuntimeError:
            # The mutation already committed. Do not turn a worker launch error into a failed approval.
            with self.ws.state(write=True) as (db, data):
                turns = self.turns(db, key)
                if turns and turns[0].phase == "ready":
                    self.forget(db, turns[0])
                    self.finish(db, data, turns[0], "文件操作已执行，后续处理未能启动", error=True)
                    return False
        return True

    def recover(self):
        """Called once on server startup, after the listening address is reserved."""
        ready = []
        with self.ws.state(write=True) as (db, data):
            for turn in self.turns(db):
                if turn.phase == "ready":
                    ready.append(turn.key)
                elif turn.phase == "running":
                    self.forget(db, turn)
                    self.finish(db, data, turn, "文件操作已执行，服务中断，后续处理未重试", error=True)
        for key in ready:
            self.start(key)

    def run(self, key):
        with self.ws.state(write=True) as (db, data):
            if not db.execute("UPDATE sandbox_turns SET phase='running' WHERE request_id=? AND phase='ready'",
                              (key,)).rowcount:
                return
            turn = self.turns(db, key)[0]
            bot = find(data["bots"], turn.bot, "Bot")
            raw, action, path, revision = db.execute("""SELECT t.frame,r.action,r.path,r.revision
                FROM sandbox_turns t JOIN sandbox_requests r ON t.request_id=r.id
                WHERE t.request_id=? AND r.status='executed'""", (key,)).fetchone()
            db.execute("UPDATE sandbox_turns SET frame=NULL WHERE request_id=?", (key,))
        receipt = {"tool": "sandbox_exec", "result": {"request_id": key, "status": "executed",
                                                      "action": action, "path": path, "revision": revision}}

        def stopped():
            with self.ws.transaction() as db:
                return not self.turns(db, key)

        def invoke(name, args, frame):
            if name != "sandbox_exec":
                raise ApiError("审批续办仅可调用原 Bot 的沙盒工具", 403)
            return self.ws._model_tool(bot, name, args, sandbox_origin=turn.source(frame))

        chat = None
        if turn.kind == "chat":
            chat = self.ws.set_bot_activity(turn.bot, key, turn.target, "responding")
        try:
            resume = self.ws.models.resume_tools
            args = (bot, json.loads(raw), receipt, [SANDBOX_TOOL], ToolExecutor(invoke), stopped)
            answer = chat.run(resume, *args) if chat else resume(*args)
            error = False
        except SandboxHandoff:
            return  # The next pending request replaced this turn atomically.
        except Exception as failure:
            answer = "文件操作已执行，后续处理失败"
            if isinstance(failure, ModelError):
                answer += f"：{failure}"
            error = True
        finally:
            if turn.kind == "chat":
                self.ws.clear_bot_activity(turn.bot, key)
        with self.ws.state(write=True) as (db, data):
            if not self.turns(db, key):
                return
            self.forget(db, turn)
            following = self.finish(db, data, turn, answer, error=error, answer=not error)
        if following:
            self.ws._start_workflow_execution(*following)
