"""Bot-scoped text operations. No host paths, command interpreter or process handles."""
import json
import re
import unicodedata
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from hashlib import sha256
from uuid import uuid4

import sandbox_review
from api_fields import ApiError, boolean, find, now


MAX_FILE = 12 * 1024
MAX_BYTES = 1024 * 1024
MAX_FILES = 128
MAX_PENDING = 16
MAX_HISTORY = 80
TTL = timedelta(hours=24)

# Exact argument sets, shared with the schema. A command line is never an operation.
FIELDS = {
    "list": (), "search": ("query",), "read": ("path",), "status": ("request_id",),
    "create": ("path", "content"), "edit": ("path", "revision", "before", "after"),
    "overwrite": ("path", "revision", "content"), "delete": ("path", "revision"),
}
READS = ("list", "search", "read", "status")


def _tool(actions):
    params = {key for op in actions for key in FIELDS[op]}
    description = (
        "仅查询本 Bot 私有文件，无写入权限。" if actions == READS else
        "仅操作本 Bot 的私有文本文件，每份最多 12 KiB。先 read 取得 revision，"
        "edit 在原文中唯一匹配 before 并替换为 after。覆盖、删除及大改须审批，不要拆分绕过。"
    )
    return {"type": "function", "function": {
        "name": "sandbox_exec",
        "description": description + "不能执行程序、联网或访问本机目录。"
                       "pending_approval 表示未执行，用户在设置 → 沙盒处理，不要轮询或重试。"
                       + "，".join(f"{op}({', '.join(FIELDS[op])})" for op in actions),
        "parameters": {
            "type": "object", "required": ["action"], "additionalProperties": False,
            "properties": {
                "action": {"type": "string", "enum": list(actions)},
                "path": {"type": "string", "description": "相对路径，例如 notes/day.md"},
                "query": {"type": "string", "description": "按字面搜索文件名和文本"},
                **{key: {"type": "string"} for key in sorted(params - {"path", "query"})},
            },
        },
    }}


SANDBOX_TOOL = _tool(FIELDS)
READ_ONLY_TOOL = _tool(READS)


def access(bot):
    return bot.get("sandbox_access", "edit")


def _path(value):
    # These are virtual keys only. Keep their spelling unambiguous in the approval UI.
    parts = value.split("/")
    if (len(value) > 160 or len(parts) > 8 or unicodedata.normalize("NFKC", value) != value
            or any(not re.fullmatch(r"[\w.-][\w .-]{0,63}", p)
                   or p.endswith((".", " ")) or p in (".", "..")
                   or re.fullmatch(r"(?i)(con|aux|nul|prn|com[0-9]|lpt[0-9])", p.split(".")[0])
                   for p in parts)):
        raise ApiError("请使用沙盒内的相对文件名，例如 notes/day.md")


def _size(value):
    if not isinstance(value, str) or len(value) > MAX_FILE or re.search(r"[\x00-\x08\x0b\x0c\x0e-\x1f\ud800-\udfff]", value):
        raise ApiError("沙盒只接受不超过 12 KiB 的 UTF-8 文本")
    size = len(value.encode("utf-8"))
    if size > MAX_FILE:
        raise ApiError("单个文件不能超过 12 KiB", 413)
    return size


def _validate(args):
    action = args.get("action") if isinstance(args, dict) else None
    if not isinstance(action, str) or action not in FIELDS:
        raise ApiError("沙盒仅开放指定的文件操作，不接受命令行或脚本", 403, code="sandbox_denied")
    if set(args) != {"action", *FIELDS[action]}:
        raise ApiError("沙盒操作参数不匹配，不允许指定其他身份或权限")
    for key in FIELDS[action]:
        _size(args[key])
    if "path" in args:
        _path(args["path"])
    if "query" in args and (not args["query"].strip() or len(args["query"]) > 128):
        raise ApiError("搜索词须为 1–128 个字符")
    for key in ("revision", "request_id"):
        if key in args and not re.fullmatch(r"[0-9a-f]{32}", args[key]):
            raise ApiError("文件版本或申请编号无效")
    return action


def _json(value):
    return json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(",", ":"))


@dataclass(frozen=True)
class Change:
    before: str | None
    after: str | None
    needs_approval: bool
    touched: int = 0


@dataclass(frozen=True)
class Review:
    """Read-only committee input. No authority, handles, credentials or other Bot data."""
    bot_id: str
    model_id: str | None
    access: str
    generation: int
    action_json: str
    needs_approval: bool
    origin: tuple | None
    reviewers: tuple = ()

    def digest(self):
        return sha256(_json(vars(self)).encode()).hexdigest()


class Sandbox:
    def __init__(self, workspace, reviewer=None):
        self.ws = workspace
        # Optional policy for every valid operation. Never call a model under a database lock.
        self.reviewer = reviewer

    @staticmethod
    def install(db):
        sandbox_review.install(db)
        db.execute("""CREATE TABLE IF NOT EXISTS sandbox_files (
            bot_id TEXT NOT NULL, path TEXT NOT NULL, revision TEXT NOT NULL,
            content TEXT NOT NULL, size INTEGER NOT NULL, touched INTEGER NOT NULL,
            PRIMARY KEY(bot_id, path))""")
        db.execute("""CREATE TABLE IF NOT EXISTS sandbox_requests (
            id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, model_id TEXT, action TEXT NOT NULL,
            path TEXT NOT NULL, digest TEXT NOT NULL, arguments TEXT, status TEXT NOT NULL,
            created_at TEXT NOT NULL, expires_at TEXT NOT NULL, finished_at TEXT, revision TEXT)""")
        db.execute("""CREATE UNIQUE INDEX IF NOT EXISTS sandbox_pending
            ON sandbox_requests(bot_id, digest) WHERE status='pending_approval'""")
        db.execute("CREATE INDEX IF NOT EXISTS sandbox_history ON sandbox_requests(bot_id, status, created_at)")
        db.execute("""CREATE INDEX IF NOT EXISTS sandbox_expiry ON sandbox_requests(expires_at)
                      WHERE status='pending_approval'""")

    @classmethod
    def policy_changed(cls, db, bot):
        # A revoke followed by an identical grant must not revive an in-flight model request.
        bot["sandbox_generation"] = bot.get("sandbox_generation", 0) + 1
        cls.invalidate(db, bot["id"])

    @staticmethod
    def invalidate(db, bot_id, path=None):
        query = """UPDATE sandbox_requests SET status='stale', arguments=NULL, finished_at=?
                   WHERE bot_id=? AND status='pending_approval'"""
        params = (now(), bot_id)
        if path is not None:
            query += " AND path=?"
            params += (path,)
        db.execute(query, params)

    @staticmethod
    def has_private_data(db, bot_id):
        return db.execute("""SELECT EXISTS(SELECT 1 FROM sandbox_files WHERE bot_id=?)
            OR EXISTS(SELECT 1 FROM sandbox_requests WHERE bot_id=? AND status='pending_approval')""",
                          (bot_id, bot_id)).fetchone()[0]

    @staticmethod
    def remove(db, bot_id):
        db.execute("DELETE FROM sandbox_reviews WHERE bot_id=?", (bot_id,))
        db.execute("DELETE FROM sandbox_requests WHERE bot_id=?", (bot_id,))
        db.execute("DELETE FROM sandbox_files WHERE bot_id=?", (bot_id,))

    @staticmethod
    def due(db):
        return db.execute("""SELECT 1 FROM sandbox_requests WHERE status='pending_approval'
                             AND expires_at<=? LIMIT 1""", (now(),)).fetchone() is not None

    @staticmethod
    def expire(db):
        stamp = now()
        db.execute("""UPDATE sandbox_requests SET status='expired', arguments=NULL, finished_at=?
                      WHERE status='pending_approval' AND expires_at<=?""", (stamp, stamp))

    @staticmethod
    def pending_ids(db):
        return [row[0] for row in db.execute("""SELECT id FROM sandbox_requests
            WHERE status='pending_approval' AND expires_at>? ORDER BY id""", (now(),))]

    def _actor(self, data, bot_id, action):
        bot = find(data["bots"], bot_id, "Bot")
        self.ws.require_capability(bot, "sandbox.exec")
        if access(bot) != "edit" and (access(bot) != "read" or action not in READS):
            raise ApiError("当前 Bot 没有这项沙盒权限", 403, code="sandbox_denied")
        return bot

    @staticmethod
    def _file(db, bot_id, path):
        row = db.execute("SELECT content, revision, touched FROM sandbox_files WHERE bot_id=? AND path=?",
                         (bot_id, path)).fetchone()
        if not row:
            raise ApiError("当前沙盒没有此文件", 404)
        return row

    def _plan(self, db, bot_id, args):
        """Compute a bounded change from the current version. No side effects."""
        action, path = args["action"], args["path"]
        if action == "create":
            if db.execute("SELECT 1 FROM sandbox_files WHERE bot_id=? AND path=?", (bot_id, path)).fetchone():
                raise ApiError("文件已存在，请先读取当前版本", 409)
            return Change(None, args["content"], False)
        old, revision, touched = self._file(db, bot_id, path)
        if revision != args["revision"]:
            raise ApiError("文件版本已变化，请重新读取", 409)
        if action == "delete":
            return Change(old, None, True)
        if action == "overwrite":
            return Change(old, args["content"], True)
        before, after = args["before"], args["after"]
        index = old.find(before)
        if not before or index < 0 or old.find(before, index + 1) >= 0 or before == after:
            raise ApiError("请提供唯一匹配的非空原文及不同的替换文本", 409)
        updated = old.replace(before, after, 1)
        _size(updated)
        # Several small replacements cannot silently rewrite an entire file.
        touched += max(len(before), len(after))
        return Change(old, updated, touched * 2 >= len(old) or touched > 1024, touched)

    def _review(self, db, data, bot_id, args, origin):
        action = args["action"]
        bot = self._actor(data, bot_id, action)
        change = None if action in READS else self._plan(db, bot_id, args)
        return Review(bot_id, bot.get("model_id"), access(bot), bot.get("sandbox_generation", 0),
                      _json(args), bool(change and change.needs_approval), origin, sandbox_review.assigned(bot)), change

    def execute(self, bot_id, payload, *, actor=None, source=None, operator=False):
        action = _validate(payload)
        args = payload.copy()
        # Actor and origin come from the running model, never from tool arguments.
        def prepare(db, data):
            if source:
                self.ws.sandbox_flow.require_source(db, data, source, bot_id)
            request, change = self._review(db, data, bot_id, args, source.origin if source else None)
            if source and source.frame and not self.ws.models.matches_provider(request.model_id, source.frame["provider"]):
                raise ApiError("模型接入地址或型号已变更", 409)
            if actor is not None and (actor["id"] != bot_id or actor.get("model_id") != request.model_id
                                      or access(actor) != request.access
                                      or actor.get("sandbox_generation", 0) != request.generation):
                raise ApiError("Bot 的模型或授权已变化，请重新发起", 409)
            return request, change

        # Do not hold a read or write transaction while consulting external reviewers.
        with self.ws.state() as (db, data):
            previous, planned = prepare(db, data)
            if previous.reviewers and not operator and not sandbox_review.valid(
                    self.ws.models.public(), find(data["bots"], bot_id, "Bot")):
                raise ApiError("审核模型配置已更改，请在设置中重新选择", 409)
            if planned and (pending := self._existing(db, previous)):
                return pending
            if action in READS and not self.reviewer and (not previous.reviewers or operator):
                return self._read(db, bot_id, args)
        verdict = "allow"
        if self.reviewer is not None:
            try:
                verdict = self.reviewer(previous)
            except Exception as error:
                raise ApiError("沙盒审核服务不可用，本次未执行", 503) from error
            if verdict not in ("allow", "review") or (action in READS and verdict != "allow"):
                raise ApiError("沙盒审核未通过", 403, code="sandbox_denied")
        votes = (sandbox_review.assess(self.ws.models, previous, args, planned)
                 if previous.reviewers and not operator else [])
        outcome = sandbox_review.decision(votes, read=action in READS,
                                          mandatory=previous.needs_approval or verdict == "review")
        with self.ws.state(write=bool(votes) or action not in READS) as (db, data):
            request, change = prepare(db, data)
            if previous != request or planned != change:
                raise ApiError("申请期间 Bot 权限或模型发生变化", 409)
            if change and (pending := self._existing(db, request)):
                return pending
            if outcome == "deny":
                result = {}
            elif action in READS:
                result = self._read(db, bot_id, args)
            elif outcome == "review":
                result = self._enqueue(db, request, args)
                if source:
                    result["notice"] = self.ws.sandbox_flow.park(db, data, source, request, result["request_id"])
            else:
                result = self._apply(db, bot_id, args, change)
            sandbox_review.record(db, bot_id, result.get("request_id") if outcome == "review" else None,
                                  action, outcome, votes)
            if votes or (change and outcome == "allow"):
                find(data["bots"], bot_id, "Bot")["sandbox_revision"] = uuid4().hex
        if outcome == "deny":
            reason = "审核模型拒绝此操作" if any(v["verdict"] == "deny" for v in votes) else "读取未获得全部审核模型许可"
            raise ApiError(reason, 403, code="sandbox_denied")
        return result

    @staticmethod
    def cancel(db, request_id):
        db.execute("""UPDATE sandbox_requests SET status='stale', arguments=NULL, finished_at=?
                      WHERE id=? AND status='pending_approval'""", (now(), request_id))

    def _read(self, db, bot_id, args):
        action = args["action"]
        if action == "status":
            row = db.execute("""SELECT status, revision, expires_at FROM sandbox_requests
                              WHERE bot_id=? AND id=?""", (bot_id, args["request_id"])).fetchone()
            if not row:
                raise ApiError("当前沙盒没有此申请", 404)
            status, revision, expires = row
            if status == "pending_approval" and expires <= now():
                status = "expired"
            return {"request_id": args["request_id"], "status": status, "revision": revision}
        if action == "read":
            content, revision, _ = self._file(db, bot_id, args["path"])
            return {"path": args["path"], "content": content, "revision": revision}
        if action == "list":
            return {"files": [row[0] for row in db.execute(
                "SELECT path FROM sandbox_files WHERE bot_id=? ORDER BY path", (bot_id,))]}
        query = args["query"]
        matches = []
        for path, text in db.execute("""SELECT path,content FROM sandbox_files
                WHERE bot_id=? AND (instr(path,?)>0 OR instr(content,?)>0) ORDER BY path LIMIT 41""",
                                     (bot_id, query, query)):
            pos = text.find(query)
            matches.append({"path": path, "excerpt": text[max(0, pos-40):pos+160] if pos >= 0 else ""})
        return {"matches": matches[:40], "truncated": len(matches) > 40}

    def _apply(self, db, bot_id, args, change, *, approved=False):
        old, updated = change.before, change.after
        path = args["path"]
        revision = None
        if updated is None:
            db.execute("DELETE FROM sandbox_files WHERE bot_id=? AND path=?", (bot_id, path))
        else:
            count, total = db.execute("SELECT count(*), coalesce(sum(size),0) FROM sandbox_files WHERE bot_id=?",
                                      (bot_id,)).fetchone()
            size = _size(updated)
            if (old is None and count >= MAX_FILES) or total - _size(old or "") + size > MAX_BYTES:
                raise ApiError("此 Bot 沙盒已达文件数或总容量上限", 409)
            revision = uuid4().hex
            db.execute("""INSERT OR REPLACE INTO sandbox_files(bot_id,path,revision,content,size,touched)
                          VALUES (?,?,?,?,?,?)""",
                       (bot_id, path, revision, updated, size, 0 if approved else change.touched))
        self.invalidate(db, bot_id, path)
        return {"status": "executed", "action": args["action"], "path": path, "revision": revision}

    def _existing(self, db, review):
        existing = db.execute("""SELECT id FROM sandbox_requests WHERE bot_id=? AND digest=?
            AND status='pending_approval' AND expires_at>?""", (review.bot_id, review.digest(), now())).fetchone()
        if not existing:
            return None
        pending = {"status": "pending_approval", "request_id": existing[0]}
        if review.origin and review.origin[0] == "chat":
            turn = self.ws.sandbox_flow.turns(db, existing[0])[0]
            pending["notice"] = self.ws.get_message(db, turn.notice)
        return pending

    def _enqueue(self, db, review, args):
        bot_id, digest = review.bot_id, review.digest()
        pending = db.execute("SELECT count(*) FROM sandbox_requests WHERE bot_id=? AND status='pending_approval'",
                             (bot_id,)).fetchone()[0]
        if pending >= MAX_PENDING:
            raise ApiError("此 Bot 待审批请求已满，请先处理已有申请", 429)
        db.execute("""DELETE FROM sandbox_requests WHERE id IN (SELECT id FROM sandbox_requests
                      WHERE bot_id=? AND status!='pending_approval' AND id NOT IN (SELECT request_id FROM sandbox_turns)
                      ORDER BY rowid DESC LIMIT -1 OFFSET ?)""",
                   (bot_id, MAX_HISTORY))
        created = datetime.now(timezone.utc)
        request_id = uuid4().hex
        db.execute("""INSERT INTO sandbox_requests
            (id,bot_id,model_id,action,path,digest,arguments,status,created_at,expires_at)
            VALUES (?,?,?,?,?,?,?,'pending_approval',?,?)""",
                   (request_id, bot_id, review.model_id, args["action"], args["path"], digest, review.action_json,
                    created.isoformat(timespec="milliseconds"), (created+TTL).isoformat(timespec="milliseconds")))
        return {"status": "pending_approval", "request_id": request_id}

    def overview(self):
        """Operator only. Full file contents are fetched separately, never synced to conversations."""
        with self.ws.state() as (db, data):
            usage = {key: (count, size) for key, count, size in db.execute(
                "SELECT bot_id, count(*), sum(size) FROM sandbox_files GROUP BY bot_id")}
            bots = []
            models = self.ws.models.public()
            for bot in data["bots"]:
                count, size = usage.get(bot["id"], (0, 0))
                enabled = "sandbox.exec" in self.ws.effective_capabilities(bot)
                bots.append({"id": bot["id"], "name": bot["name"], "access": access(bot) if enabled else "off",
                             "count": count, "bytes": size,
                             "reviewers": bot.get("sandbox_reviewers", []),
                             "reviewValid": sandbox_review.valid(models, bot),
                             "eligible": [m["id"] for m in sandbox_review.eligible(models, bot)],
                             "reviews": sandbox_review.recent(db, bot["id"])})
            stamp = now()
            requests = db.execute("""SELECT id,bot_id,model_id,action,path,created_at,expires_at,
                CASE WHEN status='pending_approval' AND expires_at<=? THEN 'expired' ELSE status END AS state
                FROM sandbox_requests ORDER BY state='pending_approval' DESC, rowid DESC""", (stamp,))
            recent, pending = [], []
            for row in requests:
                request_id, bot_id, model_id, action, path, created, expires, status = row
                item = {"id": request_id, "botId": bot_id, "modelId": model_id, "action": action, "path": path,
                        "createdAt": created, "expiresAt": expires, "status": status}
                if status == "pending_approval":
                    pending.append(item)
                elif len(recent) < 20:
                    recent.append(item)
                else:
                    break
            return {"bots": bots, "pending": pending, "recent": recent,
                    "models": [{"id": m["id"], "name": m["name"]} for m in models if not m.get("demo")],
                    "limits": {"files": MAX_FILES, "bytes": MAX_BYTES, "file": MAX_FILE,
                               "reviewers": sandbox_review.MAX_REVIEWERS}}

    def _pending(self, db, data, request_id):
        row = db.execute("""SELECT bot_id,arguments,digest,status,expires_at FROM sandbox_requests
                          WHERE id=?""", (request_id,)).fetchone()
        if not row:
            raise ApiError("未找到此申请", 404)
        bot_id, raw, digest, status, expires = row
        if status != "pending_approval" or expires <= now():
            raise ApiError("申请已处理、已过期或已失效", 409)
        args = json.loads(raw)
        origin = self.ws.sandbox_flow.origin(db, request_id)
        _validate(args)
        review, change = self._review(db, data, bot_id, args, origin)
        if change is None or review.digest() != digest:
            raise ApiError("申请内容或授权已变化", 409)
        return bot_id, args, digest, change

    def preview(self, request_id):
        with self.ws.state() as (db, data):
            bot_id, args, digest, change = self._pending(db, data, request_id)
            bot = find(data["bots"], bot_id, "Bot")
            names = {m["id"]: m["name"] for m in self.ws.models.public()}
            votes = [{**v, "name": names.get(v["modelId"], "已移除模型")} for v in sandbox_review.for_request(db, request_id)]
            return {"id": request_id, "botId": bot_id, "digest": digest, "action": args["action"],
                    "botName": bot["name"], "modelName": names.get(bot.get("model_id")), "reviews": votes,
                    "source": self.ws.sandbox_flow.description(db, data, request_id),
                    "path": args["path"], "before": change.before, "after": change.after}

    def decide(self, db, data, request_id, payload):
        if not isinstance(payload, dict) or set(payload) != {"approved", "digest"}:
            raise ApiError("审批只接收决定和申请摘要")
        approved = boolean(payload["approved"], "审批结果")
        bot_id, args, digest, change = self._pending(db, data, request_id)
        if payload["digest"] != digest:
            raise ApiError("审批内容不一致，请重新查看", 409)
        # Take this row out of the pending set before invalidating sibling requests.
        # Any error rolls back both the decision and the file operation.
        status = "executed" if approved else "rejected"
        db.execute("UPDATE sandbox_requests SET status=?, arguments=NULL, finished_at=? WHERE id=?",
                   (status, now(), request_id))
        if approved:
            result = self._apply(db, bot_id, args, change, approved=True)
            db.execute("UPDATE sandbox_requests SET revision=? WHERE id=?", (result["revision"], request_id))
            find(data["bots"], bot_id, "Bot")["sandbox_revision"] = uuid4().hex
        return {"status": status, "request_id": request_id}
