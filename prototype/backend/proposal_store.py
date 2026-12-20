"""SQLite storage and bounded model work for proposal collaboration."""
import json
from datetime import datetime
from hashlib import sha256
from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
from threading import Event, Lock, Thread
from time import time

import group_chapters
from api_fields import ApiError, now
from models import ChatTurn, ModelError, ModelInterrupted, ModelTransientError
from proposals import OWNER, Proposal, entry, field, key, require, unique_ids
from voting import VoteError

SAFE_ACTIONS = {"annotate", "reanchor", "discuss", "propose", "stance", "vote", "merge"}
MAX_AUTO_ATTEMPTS = 4
TRANSIENT_BACKOFF = (2.0, 5.0, 15.0)
TRANSIENT_HTTP_CODES = (408, 425, 429, 500, 502, 503, 504)
TRANSIENT_ERRORS = {f"模型服务返回 HTTP {code}" for code in TRANSIENT_HTTP_CODES} | {"模型服务连接中断或未能完成回复"}


def excerpt(text, limit):
    return text if len(text) <= limit else text[:limit - 1] + "…"


def model_edit(edit):
    if not edit:
        return None
    return {name: edit[name] for name in ("kind", "text", "basis", "version", "author_id") if name in edit}


def issue_context(proposal, issue, notes, *, include_suggestions):
    messages = issue["messages"][-3:]
    discussion = [{"author_id": message["author_id"],
                   "text": message["text"] if index == len(messages) - 1 else excerpt(message["text"], 350)}
                  for index, message in enumerate(messages)]
    # Give each author one slot before considering a second note by the same author.
    latest_by_author = {}
    for note in reversed(notes):
        latest_by_author.setdefault(note["author_id"], note)
    selected = list(latest_by_author.values())[:8]
    selected_ids = {note["id"] for note in selected}
    for note in reversed(notes):
        if len(selected) == 8:
            break
        if note["id"] not in selected_ids:
            selected.append(note)
    opinions = []
    for note in selected:
        item = {"author_id": note["author_id"], "kind": note["kind"], "sentence_ids": note["sentence_ids"],
                "text": excerpt(note["text"], 420), "basis": excerpt(note["basis"], 260)}
        if span := note.get("span"):
            item["span"] = {key: span[key] for key in ("sentence_id", "start", "end")}
        if include_suggestions and note.get("suggestion"):
            item["suggestion"] = excerpt(note["suggestion"], 500)
        opinions.append(item)
    data = {"issue": {"id": issue["id"], "title": excerpt(issue["title"], 100),
                      "messages": discussion, "proposal": model_edit(issue.get("proposal"))},
            "annotations": opinions, "anchors": proposal.anchors(issue["sentence_ids"])}
    if len(notes) > len(opinions):
        data["omitted_annotation_count"] = len(notes) - len(opinions)
    if issue.get("reopens"):
        previous = entry(proposal.d["issues"], issue["reopens"], "原议题")
        old_edit = previous.get("proposal")
        data["previous_issue"] = {"title": previous["title"], "status": previous["status"]}
        if old_edit:
            data["previous_issue"]["proposal"] = {"kind": old_edit["kind"], "basis": excerpt(old_edit["basis"], 260),
                                                  "text": excerpt(old_edit["text"], 420)}
    return data


def vote_context(vote):
    anchors = {}
    options = []
    for item in vote["options"]:
        for anchor in item["anchors"]:
            anchors[anchor["id"]] = anchor
        options.append({**model_edit(item), "id": item["id"], "label": item["label"],
                        "sentence_ids": [anchor["id"] for anchor in item["anchors"]]})
    return {"options": options, "anchors": list(anchors.values())}


def active_activity_slots(proposal):
    data = proposal.d
    activity = data["activity"]
    phase = data["phase"]
    active = set()
    if phase == "draft":
        active.add("draft")
        revision = str(data["body_revision"])
        whole_prefix = f"annotation:draft:{revision}:"
        whole_actors = {slot[len(whole_prefix):] for slot in activity if slot.startswith(whole_prefix)}
        active.update(slot for slot in activity if slot.startswith(whole_prefix))
        paragraph_ids = {paragraph["id"] for paragraph in data["paragraphs"]}
        for slot in activity:
            if not slot.startswith("annotation:") or slot.startswith("annotation:draft:"):
                continue
            parts = slot.split(":")
            if len(parts) == 3 and parts[1] in paragraph_ids and parts[2] not in whole_actors:
                active.add(slot)
    elif phase in {"reading", "review_collect"}:
        prefix = f"annotation:{phase}:{data['body_revision']}:"
        active.update(slot for slot in activity if slot.startswith(prefix))
    elif phase in {"discussion", "review"} and data.get("active_issue_id"):
        issue = next((row for row in data["issues"] if row["id"] == data["active_issue_id"]), None)
        if issue:
            base = f"issue:{phase}:{issue['id']}:"
            window = issue.get("window_id")
            version = issue["proposal"]["version"] if issue.get("proposal") else 0
            for slot in activity:
                if not slot.startswith(base):
                    continue
                if window and slot.startswith(base + str(window) + ":"):
                    active.add(slot)
                elif slot.startswith(base + str(version) + ":"):
                    active.add(slot)
    if phase == "frozen":
        for vote in data["votes"]:
            if vote["status"] == "open":
                prefix = f"vote:{vote['id']}:"
                active.update(slot for slot in activity if slot.startswith(prefix))
    return active


def cleanup_activity(proposal):
    active = active_activity_slots(proposal)
    phase = proposal.d["phase"]
    active_issue_id = proposal.d.get("active_issue_id")
    changed = False
    for slot, row in proposal.d["activity"].items():
        if slot in active or row.get("state") == "complete":
            continue
        if (row.get("state") == "running" and row.get("retry_at") is None and active_issue_id
                and phase in {"discussion", "review"} and slot.startswith(f"issue:{phase}:{active_issue_id}:")):
            continue
        if row.get("state") in {"running", "failed", "interrupted"} or row.get("retry_at") is not None:
            row.update(state="complete", superseded=True, retry_at=None,
                       reason="阶段已结束，任务不再继续", finished_at=row.get("finished_at") or now())
            changed = True
    return changed


def is_transient_reason(reason):
    return isinstance(reason, str) and reason in TRANSIENT_ERRORS


class Proposals:
    def __init__(self, workspace):
        self.ws = workspace
        self.stopping = Event()
        self.pool = ThreadPoolExecutor(max_workers=8, thread_name_prefix="proposal-model")
        self.timer = None
        self.turn_lock = Lock()
        self.turns = {}

    @staticmethod
    def install(db):
        db.execute("""CREATE TABLE IF NOT EXISTS proposals (
            id TEXT PRIMARY KEY, group_id TEXT NOT NULL, phase TEXT NOT NULL, due REAL, payload TEXT NOT NULL)""")
        db.execute("CREATE INDEX IF NOT EXISTS proposals_group ON proposals(group_id)")
        db.execute("CREATE INDEX IF NOT EXISTS proposals_due ON proposals(due) WHERE due IS NOT NULL")

    @staticmethod
    def read(db, proposal_id, required=True):
        row = db.execute("SELECT payload FROM proposals WHERE id=?", (proposal_id,)).fetchone()
        if not row and required:
            raise ApiError("找不到方案", 404)
        return Proposal(json.loads(row[0])) if row else None

    @staticmethod
    def group(db, group_id, active=False):
        sql = "SELECT payload FROM proposals WHERE group_id=?"
        if active:
            sql += " AND phase<>'published'"
        sql += " ORDER BY (phase='published'), rowid DESC LIMIT 1"
        row = db.execute(sql, (group_id,)).fetchone()
        return Proposal(json.loads(row[0])) if row else None

    @staticmethod
    def save(db, proposal, *, create=False):
        data = proposal.d
        if not create:
            cleanup_activity(proposal)
        data["revision"] += 1
        payload = json.dumps(data, ensure_ascii=False)
        if create:
            db.execute("INSERT INTO proposals VALUES (?,?,?,?,?)",
                       (data["id"], data["group_id"], data["phase"], proposal.due(), payload))
        else:
            db.execute("UPDATE proposals SET phase=?,due=?,payload=? WHERE id=?",
                       (data["phase"], proposal.due(), payload, data["id"]))
            if data["phase"] == "published" and data["history"] and data["history"][-1]["action"] == "publish":
                group_chapters.seal(db, data["group_id"], data["title"][:80],
                                    event_key=f"proposal:{data['id']}:{data['published_at']}")

    def room(self, db, group_id):
        data = self.ws.read_workspace(db)
        group = entry(data["groups"], group_id, "群聊")
        roster = {bot["id"]: bot for bot in data["bots"] if bot["id"] in group["member_ids"]}
        return group, roster

    def create(self, group_id, payload):
        title = field(payload.get("title"), "方案标题", 160)
        goal = field(payload.get("goal"), "方案目标", 5000)
        raw = payload.get("constraints")
        if isinstance(raw, list):
            require(len(raw) <= 30, "最多填写 30 条约束")
            constraints = "\n".join(field(line, "约束", 500) for line in raw)
        else:
            constraints = field(raw, "必要约束", 5000, optional=True)
        members = unique_ids(payload.get("member_ids"), "正式成员", 50)
        writer = payload.get("writer_id")
        require(writer in members, "主写人必须在正式成员中")
        include_owner = payload.get("include_owner", False)
        automatic = payload.get("auto_advance", True)
        require(type(automatic) is bool, "自动协作须为布尔值")
        require(type(include_owner) is bool, "用户表态资格须为布尔值")
        seconds = payload.get("phase_seconds", 120)
        paragraphs = payload.get("draft_paragraphs", 3)
        require(type(seconds) is int and 5 <= seconds <= 3600, "阶段时限须为 5 至 3600 秒")
        require(type(paragraphs) is int and 1 <= paragraphs <= 12, "自动起草段数须为 1 至 12")
        with self.ws.transaction(write=True) as db:
            _, roster = self.room(db, group_id)
            require(set(members) <= roster.keys(), "正式成员须当前在群内")
            proposal = Proposal({
                "id": key(), "group_id": group_id, "title": title, "goal": goal, "constraints": constraints,
                "writer_id": writer, "member_ids": members, "include_owner": include_owner,
                "phase_seconds": seconds, "draft_paragraphs": paragraphs, "phase": "draft", "revision": 0,
                "auto_advance": automatic,
                "body_revision": 0, "deadline": None, "paragraphs": [], "annotations": [], "issues": [],
                "active_issue_id": None, "votes": [], "history": [], "queue": [], "activity": {},
                "paused": False, "paused_at": None,
                "published_at": None, "created_at": now(), "requests": {},
            })
            proposal.audit("create", writer_id=writer, member_ids=members[:], include_owner=include_owner)
            self.save(db, proposal, create=True)
        return {"proposal": self.snapshot(proposal)}

    @staticmethod
    def snapshot(proposal):
        data = proposal.public()
        data.pop("requests", None)
        return data

    def for_group(self, group_id, payload=None):
        with self.ws.transaction() as db:
            self.room(db, group_id)
            draft = self.group(db, group_id)
        if not draft:
            return {"proposal": None}
        return self.get(draft.d["id"])

    def list_for_group(self, group_id, payload=None):
        with self.ws.transaction() as db:
            self.room(db, group_id)
            rows = db.execute(
                "SELECT id, phase, payload FROM proposals WHERE group_id=? ORDER BY (phase='published'), rowid DESC",
                (group_id,)).fetchall()
        result = []
        for proposal_id, phase, raw in rows:
            proposal = Proposal(json.loads(raw))
            result.append({
                "id": proposal_id,
                "group_id": group_id,
                "title": proposal.d.get("title", ""),
                "goal": proposal.d.get("goal", ""),
                "phase": phase,
                "revision": proposal.d.get("revision", 0),
                "created_at": proposal.d.get("created_at"),
                "published_at": proposal.d.get("published_at"),
                "auto_advance": proposal.d.get("auto_advance", True),
                "paused": bool(proposal.d.get("paused", False)),
                "active_issue_id": proposal.d.get("active_issue_id"),
                "issue_count": len(proposal.d.get("issues", [])),
                "pending_count": sum(1 for row in proposal.d.get("issues", [])
                                     if row.get("status") not in {"resolved", "decided", "merged"}),
                "vote_count": sum(1 for row in proposal.d.get("votes", []) if row.get("status") == "open"),
            })
        return {"proposals": result}

    def expire_one(self, proposal_id, clock):
        with self.ws.transaction() as db:
            row = db.execute("SELECT due FROM proposals WHERE id=?", (proposal_id,)).fetchone()
        if not row or row[0] is None or row[0] > clock:
            return
        with self.ws.transaction(write=True) as db:
            proposal = self.read(db, proposal_id, required=False)
            if proposal and proposal.due() is not None and proposal.due() <= clock:
                proposal.expire(clock)
                self.save(db, proposal)

    def get(self, proposal_id, payload=None):
        self.expire_one(proposal_id, time())
        with self.ws.transaction() as db:
            proposal = self.read(db, proposal_id)
            self.room(db, proposal.d["group_id"])
        if payload and payload.get("after") == proposal.d["revision"]:
            return {"unchanged": True}
        return {"proposal": self.snapshot(proposal)}

    def action(self, proposal_id, payload):
        return self.act(proposal_id, payload, OWNER)

    def act(self, proposal_id, payload, actor, *, group_id=None, model_id=None):
        clock = time()
        self.expire_one(proposal_id, clock)
        name = payload.get("action")
        if actor != OWNER:
            require(isinstance(name, str) and name in SAFE_ACTIONS, "该方案动作须由用户执行", 403)
        jobs = []
        with self.ws.transaction(write=True) as db:
            proposal = self.read(db, proposal_id)
            clock = time()
            if proposal.due() is not None and proposal.due() <= clock:
                proposal.expire(clock)
            if group_id is not None:
                require(group_id == proposal.d["group_id"], "方案属于其他会话", 403)
            _, roster = self.room(db, proposal.d["group_id"])
            if actor != OWNER:
                require(actor in roster and roster[actor].get("model_id") == model_id, "当前 Bot 已离开群或模型已变化", 403)
            request_id = payload.get("request_id")
            if request_id is not None:
                request_id = field(request_id, "请求编号", 100)
                signature = json.dumps({k: v for k, v in payload.items() if k != "request_id"},
                                       sort_keys=True, ensure_ascii=True)
                # The request lives only in the private snapshot. Keep a digest instead of the original payload.
                signature = sha256(signature.encode()).hexdigest()
                claim = f"{actor}:{request_id}"
                previous = proposal.d["requests"].get(claim)
                if previous:
                    require(previous == signature, "请求编号已被不同操作使用", 409)
                    return {"proposal": self.snapshot(proposal)}
            if "revision" in payload:
                require(type(payload["revision"]) is int and payload["revision"] == proposal.d["revision"],
                        "方案版本已变化，请刷新后重试", 409)
            if proposal.paused and name not in {"pause", "resume"}:
                require(False, "方案已暂停，请先继续方案", 409)
            if name == "reopen":
                active = self.group(db, proposal.d["group_id"], active=True)
                require(not active or active.d["id"] == proposal_id, "本群已有新方案，请先处理该方案", 409)
            if name == "start_drafting":
                bot = roster.get(proposal.d["writer_id"])
                require(bot and bot.get("model_id") and proposal.phase == "draft", "没有可用主写人或起草已结束", 409)
                activity = proposal.d["activity"].get("draft")
                require(not activity or activity["state"] != "running" or activity.get("retry_at") is not None, "主写人正在起草", 409)
                job = self.claim(proposal, "draft", bot["id"], reset_attempts=True)
                jobs = [(self.draft_job, (proposal_id, job, bot))]
            elif name == "ask_bots":
                if payload.get("vote_id"):
                    ballot = entry(proposal.d["votes"], payload["vote_id"], "分歧投票")
                    require(ballot["status"] == "open", "该投票已结束", 409)
                if proposal.automatic and proposal.phase in {"discussion", "review"}:
                    jobs = self.auto_issue_jobs(proposal, roster, retry=True)
                else:
                    jobs = self.plan_model_jobs(proposal, roster, vote_id=payload.get("vote_id"), retry=True)
                require(jobs, "此窗口暂无可请求的 Bot，或相关 Bot 已在处理", 409)
            elif name == "set_members":
                require(actor == OWNER and proposal.phase in {"draft", "reading", "review_collect"},
                        "只能在正式表态窗口开始前调整名单", 409)
                members = unique_ids(payload.get("member_ids"), "正式成员", 50)
                include_owner = payload.get("include_owner", proposal.d["include_owner"])
                require(set(members) <= roster.keys() and proposal.d["writer_id"] in members and type(include_owner) is bool,
                        "成员须来自当前群并保留主写人")
                proposal.d.update(member_ids=members, include_owner=include_owner)
                proposal.audit("set_members", member_ids=members[:], include_owner=include_owner)
            else:
                proposal.perform(payload, actor, clock)
            if request_id is not None:
                proposal.d["requests"][claim] = signature
                if len(proposal.d["requests"]) > 1000:
                    del proposal.d["requests"][next(iter(proposal.d["requests"]))]
            self.save(db, proposal)
        if name == "pause":
            self.cancel_turns(proposal_id)
        for callback, args in jobs:
            self.submit(callback, *args)
        return {"proposal": self.snapshot(proposal)}

    @staticmethod
    def claim(proposal, slot, actor, *, reset_attempts=False):
        prior = proposal.d["activity"].get(slot) or {}
        attempts = 1 if reset_attempts else max(1, int(prior.get("attempts", 0)) + 1)
        job = {"id": key(), "actor_id": actor, "state": "running", "started_at": now(), "slot": slot, "attempts": attempts}
        proposal.d["activity"][slot] = job
        return job.copy()

    @staticmethod
    def actor_busy(proposal, actor, exclude_slot=None):
        for slot, row in proposal.d["activity"].items():
            if slot == exclude_slot or row.get("actor_id") != actor:
                continue
            if row.get("state") == "running":
                return True
        return False

    @staticmethod
    def retry_ready(row, retry=False):
        if row is None:
            return True
        state = row.get("state")
        if state == "complete":
            return False
        if state in {"failed", "interrupted"}:
            return bool(retry)
        if state != "running":
            return False
        retry_at = row.get("retry_at")
        if retry_at is None:
            return False
        if retry:
            return True
        return retry_at <= time() and int(row.get("attempts", 1)) < MAX_AUTO_ATTEMPTS

    @staticmethod
    def whole_draft_tracked(proposal, actor):
        slot = f"annotation:draft:{proposal.d['body_revision']}:{actor}"
        row = proposal.d["activity"].get(slot)
        return row is not None and (row.get("state") in {"running", "complete"} or row.get("retry_at") is not None)

    def bot_view(self, group_id, actor, model_id, *, proposal_id=None):
        with self.ws.transaction() as db:
            _, roster = self.room(db, group_id)
            proposal = self.read(db, proposal_id) if proposal_id else self.group(db, group_id)
            require(proposal and proposal.d["group_id"] == group_id, "当前群没有这个方案", 404)
            bot = roster.get(actor)
            require(bot and actor in proposal.d["member_ids"] and bot.get("model_id") == model_id,
                    "当前 Bot 不在方案正式成员名单", 403)
        data = proposal.d
        issues = [row for row in data["issues"] if row["cycle"] != "backlog" or row.get("blocking")]
        return {"id": data["id"], "title": data["title"], "phase": data["phase"], "goal": data["goal"],
                "constraints": data["constraints"], "sentences": proposal.sentence_rows()[-40:],
                "active_issue_id": data["active_issue_id"],
                "issues": [{k: row[k] for k in ("id", "title", "sentence_ids", "status", "proposal")}
                           for row in issues[-12:]],
                "votes": [{k: vote[k] for k in ("id", "issue_id", "status", "options", "winner_id")}
                          for vote in data["votes"][-4:]]}

    @staticmethod
    def current(proposal, job):
        row = proposal.d["activity"].get(job["slot"], {})
        return row.get("id") == job["id"] and row.get("state") == "running"

    def submit(self, callback, *args):
        if self.stopping.is_set():
            return
        try:
            self.pool.submit(callback, *args)
        except RuntimeError:
            self.finish(args[0], args[1], "interrupted", "服务正在停止")

    def finish(self, proposal_id, job, state, reason=None):
        with self.ws.transaction(write=True) as db:
            proposal = self.read(db, proposal_id, required=False)
            if proposal and self.current(proposal, job):
                proposal.d["activity"][job["slot"]].update(state=state, reason=reason, finished_at=now(), retry_at=None)
                self.save(db, proposal)

    def defer(self, proposal_id, job, error):
        with self.ws.transaction(write=True) as db:
            proposal = self.read(db, proposal_id, required=False)
            if not proposal or not self.current(proposal, job):
                return
            row = proposal.d["activity"][job["slot"]]
            attempts = int(row.get("attempts", job.get("attempts", 1)))
            if attempts >= MAX_AUTO_ATTEMPTS:
                row.update(state="failed", reason=str(error), finished_at=now(), retry_at=None)
            else:
                delay = error.retry_after if getattr(error, "retry_after", None) is not None else TRANSIENT_BACKOFF[min(attempts - 1, len(TRANSIENT_BACKOFF) - 1)]
                retry_at = time() + max(0.05, float(delay))
                deadline = proposal.due()
                if deadline is not None and retry_at >= deadline - 0.5:
                    row.update(state="running", retry_at=deadline + 1.0, finished_at=None,
                               reason=f"{error}，当前阶段结束前将不再重试，稍后自动进入下一阶段（第 {attempts}/{MAX_AUTO_ATTEMPTS} 次）")
                else:
                    stamp = datetime.fromtimestamp(retry_at).strftime("%H:%M:%S")
                    row.update(state="running", retry_at=retry_at, finished_at=None,
                               reason=f"{error}，将于 {stamp} 自动重试（第 {attempts}/{MAX_AUTO_ATTEMPTS} 次）")
            self.save(db, proposal)

    def draft_job(self, proposal_id, job, bot):
        try:
            with self.ws.transaction() as db:
                proposal = self.read(db, proposal_id)
                total = proposal.d["draft_paragraphs"]
                start = len(proposal.d["paragraphs"]) if proposal.automatic else 0
                limit = max(start, total) if proposal.automatic else max(1, total)
                body_revision = proposal.d["body_revision"]
            for index in range(start, limit):
                if self.stopping.is_set():
                    raise ApiError("服务正在停止", 409)
                with self.ws.transaction() as db:
                    proposal = self.checked_job(db, proposal_id, job, bot, {"draft"})
                    require(proposal.d["body_revision"] == body_revision and proposal.d["writer_id"] == bot["id"],
                            "起草时正文或主写人已经变化", 409)
                    paragraphs = [[row["text"] for row in paragraph["sentences"] if row["state"] == "active"]
                                  for paragraph in proposal.d["paragraphs"]]
                    earlier = [excerpt(parts[0], 140) for parts in paragraphs[:-2] if parts]
                    context = {"title": proposal.d["title"], "goal": proposal.d["goal"], "constraints": proposal.d["constraints"],
                               "earlier_paragraph_excerpts": earlier[-12:],
                               "existing_text": "\n".join(" ".join(parts) for parts in paragraphs[-2:])[-3400:],
                               "outline_position": index + 1, "paragraph_count": limit}
                    timeout = proposal.d["phase_seconds"]
                prompt = ("继续执笔同一份方案，本次只输出下一段完整正文，避免重复已写内容。"
                          '末段应收束全文。返回 {"text":"完整段落"}。')
                value = self.model(proposal_id, bot, prompt, context, timeout)
                jobs = []
                with self.ws.transaction(write=True) as db:
                    proposal = self.checked_job(db, proposal_id, job, bot, {"draft"})
                    require(proposal.d["body_revision"] == body_revision and proposal.d["writer_id"] == bot["id"],
                            "起草时正文或主写人已经变化", 409)
                    paragraph = proposal.paragraph(value.get("text"), bot["id"])
                    body_revision = proposal.d["body_revision"]
                    _, roster = self.room(db, proposal.d["group_id"])
                    jobs = self.plan_model_jobs(proposal, roster, paragraph=paragraph, exclude={bot["id"]})
                    if index + 1 == limit and not proposal.automatic:
                        proposal.perform({"action": "finish_draft"}, bot["id"], time())
                    self.save(db, proposal)
                for callback, args in jobs:
                    self.submit(callback, *args)
            self.finish(proposal_id, job, "complete")
        except ModelTransientError as error:
            self.defer(proposal_id, job, error)
        except (ApiError, VoteError, ModelError, ValueError, TypeError) as error:
            self.finish(proposal_id, job, "failed", str(error))
        except Exception as error:
            self.finish(proposal_id, job, "failed", f"起草任务失败（{type(error).__name__}）")

    def checked_job(self, db, proposal_id, job, bot, phases):
        proposal = self.read(db, proposal_id)
        _, roster = self.room(db, proposal.d["group_id"])
        current = roster.get(bot["id"])
        require(not self.stopping.is_set() and self.current(proposal, job) and not proposal.paused
                and proposal.phase in phases
                and current and current.get("model_id") == bot.get("model_id") and bot["id"] in proposal.d["member_ids"],
                "模型任务所属窗口、成员或模型已变化", 409)
        return proposal

    def plan_model_jobs(self, proposal, roster, paragraph=None, exclude=(), vote_id=None, retry=False, existing_only=False):
        result = []
        issue = next((row for row in proposal.d["issues"] if row["id"] == proposal.d["active_issue_id"]), None)
        vote = next((row for row in proposal.d["votes"] if row["status"] == "open"
                     and (vote_id is None or row["id"] == vote_id)), None)
        for actor in proposal.d["member_ids"]:
            bot = roster.get(actor)
            if actor in exclude or not bot or not bot.get("model_id"):
                continue
            if proposal.automatic and actor == proposal.d["writer_id"] and proposal.phase in {"draft", "reading", "review_collect"}:
                continue
            context = {"title": proposal.d["title"], "goal": proposal.d["goal"], "constraints": proposal.d["constraints"]}
            if proposal.phase in {"draft", "reading", "review_collect"} and proposal.sentence_rows():
                allowed = [row["id"] for row in (paragraph["sentences"] if paragraph else proposal.sentence_rows())
                           if row["state"] == "active"]
                if proposal.automatic and proposal.phase == "reading" and not paragraph:
                    reviewed = {row["id"] for part in proposal.d["paragraphs"] for row in part["sentences"]
                                if (job := proposal.d["activity"].get(f"annotation:{part['id']}:{actor}", {})).get("state") == "complete"
                                and not job.get("superseded") and row["version"] == 1}
                    allowed = [identity for identity in allowed if identity not in reviewed]
                if proposal.automatic and proposal.phase == "review_collect":
                    changed = {row["id"] for event in proposal.d["history"] if event["action"] == "write_back"
                               for row in event["after"]}
                    allowed = [identity for identity in allowed if identity in changed]
                if not allowed:
                    continue
                anchors = proposal.anchors(allowed)
                scope = "annotation:" + (paragraph["id"] if paragraph else proposal.phase + ":" + str(proposal.d["body_revision"]))
                prompt = ('阅读这批句子或复核全文。最多提出三条独立意见，只按已提供的句子 ID 锚定。'
                          '返回 {"annotations":[{"sentence_ids":["id"],"kind":"addition 或 challenge",'
                          '"text":"意见","basis":"依据","suggestion":"可选写法","issue_id":"可选原议题编号","new_problem":"此前未覆盖的问题"}]}。'
                          '没有必要意见就返回空数组。')
                if proposal.automatic:
                    prompt += ("只提会改变方案范围、可行性、验收或带来实质风险的问题。"
                               "同一问题用一条意见表达，措辞和一般补充可省略。")
                    if proposal.phase == "review_collect":
                        prompt += ("只检查已写回的改动是否引入新的实质问题。"
                                   "与已有议题实质相同的意见不再提交，也不要要求重新讨论原问题。")
                visible = anchors[-120:]
                context["anchors"] = visible
                if proposal.phase == "review_collect":
                    current_ids = {row["id"] for row in visible}
                    context["review_issues"] = [{"id": row["id"], "title": excerpt(row["title"], 80),
                                                  "sentence_ids": [identity for identity in row["sentence_ids"] if identity in current_ids],
                                                  "status": row["status"]} for row in proposal.d["issues"]
                                                 if current_ids.intersection(row["sentence_ids"])][-12:]
                target = {"type": "annotate", "anchors": {row["id"]: row for row in context["anchors"]},
                          "phase": proposal.phase}
            elif issue and proposal.phase in {"discussion", "review"}:
                scope = "issue:" + proposal.phase + ":" + issue["id"] + ":" + str(issue["proposal"]["version"] if issue["proposal"] else 0)
                context.update(issue_context(proposal, issue, proposal.issue_notes(issue),
                                             include_suggestions=not issue["proposal"]))
                target = {"type": "issue", "issue_id": issue["id"], "phase": proposal.phase,
                          "version": issue["proposal"]["version"] if issue["proposal"] else None}
                if not issue["proposal"] and actor == proposal.d["writer_id"]:
                    prompt = ('整合本议题各项注释。返回 {"action":"propose","kind":"replace、append、delete、keep 或 defer",'
                              '"text":"拟写回文字","basis":"依据"}。keep、delete、defer 时省略 text。')
                elif issue["proposal"]:
                    if actor in issue["stances"]:
                        continue
                    prompt = ('独立对这个版本的拟处理文本表态。返回 {"action":"stance","stance":"agree、disagree 或 unsure",'
                              '"text":"可选的简短理由"}。')
                else:
                    prompt = '就这一个议题给出具体处理建议，返回 {"action":"discuss","text":"建议"}。'
            elif proposal.phase == "frozen" and vote and actor in vote["voters"] and actor not in vote["ballots"]:
                scope = "vote:" + vote["id"]
                target = {"type": "vote", "vote_id": vote["id"], "phase": proposal.phase}
                context.update(vote_context(vote))
                prompt = '根据选项中的句子 ID 对照 anchors 原文，独立选择一项已冻结的处理选项。返回 {"option_id":"选项 ID"}，弃权填 null。'
            else:
                continue
            slot = scope + ":" + actor
            previous = proposal.d["activity"].get(slot)
            if existing_only and previous is None:
                continue
            if paragraph is not None and proposal.phase == "draft" and self.whole_draft_tracked(proposal, actor):
                continue
            if previous is not None and not self.retry_ready(previous, retry):
                continue
            if self.actor_busy(proposal, actor, exclude_slot=slot):
                continue
            job = self.claim(proposal, slot, actor, reset_attempts=retry)
            deadline = vote["deadline"] if target["type"] == "vote" else proposal.d["deadline"]
            result.append((self.contribution_job, (proposal.d["id"], job, bot, prompt, context, target,
                                                     proposal.d["phase_seconds"], deadline)))
        return result

    def contribution_job(self, proposal_id, job, bot, prompt, context, target, timeout, deadline):
        try:
            if self.stopping.is_set():
                raise ApiError("服务正在停止", 409)
            if target.get("window") and target["type"] == "issue":
                with self.ws.transaction(write=True) as db:
                    proposal = self.checked_job(db, proposal_id, job, bot, {target["phase"]})
                    issue = proposal.active_issue(target["issue_id"])
                    clock = time()
                    require(issue.get("window_id") == target["window"] and proposal.d["deadline"] > clock,
                            "议题讨论窗口已更换", 409)
                    turn = issue.get("turn") or {}
                    deadline = turn["deadline"] if turn.get("slot") == job["slot"] else min(deadline, clock + timeout)
                    require(deadline > clock, "本次发言已超时", 409)
                    issue["turn"] = {"slot": job["slot"], "job_id": job["id"], "actor_id": bot["id"],
                                     "stage": target["stage"], "deadline": deadline}
                    self.save(db, proposal)
            if deadline is not None:
                timeout = min(timeout, deadline - time())
                require(timeout > 0, "模型任务所属窗口已关闭", 409)
            value = self.model(proposal_id, bot, prompt, context, timeout)
            actor = bot["id"]
            with self.ws.transaction(write=True) as db:
                phases = {"draft", "reading"} if target["phase"] in {"draft", "reading"} else {target["phase"]}
                proposal = self.checked_job(db, proposal_id, job, bot, phases)
                clock = time()
                require(proposal.d["deadline"] is None or proposal.d["deadline"] > clock,
                        "模型返回时窗口已结束", 409)
                if target["type"] == "annotate":
                    rows = value.get("annotations")
                    require(isinstance(rows, list) and len(rows) <= 3 and all(isinstance(row, dict) for row in rows),
                            "模型注释格式无效")
                    for row in rows:
                        ids = unique_ids(row.get("sentence_ids"), "关联句子", 20)
                        require(set(ids) <= target["anchors"].keys(), "模型引用了未读取的句子")
                        proposal.perform({**row, "anchors": [target["anchors"][identity] for identity in ids],
                                          "action": "annotate"}, actor, clock)
                elif target["type"] == "issue":
                    active = proposal.active_issue(target["issue_id"])
                    version = active["proposal"]["version"] if active["proposal"] else None
                    action = value.get("action")
                    allowed = target.get("allowed") or ({"stance"} if target["version"] is not None else (
                        {"propose"} if actor == proposal.d["writer_id"] else {"discuss"}))
                    require(isinstance(action, str) and action in allowed, "模型动作超出本轮授权", 403)
                    require(action == "discuss" or version == target["version"], "模型返回时拟处理版本已变化", 409)
                    if proposal.automatic:
                        require(active.get("window_id") == target["window"], "议题讨论窗口已更换", 409)
                        turn = active.get("turn") or {}
                        require(turn.get("job_id") == job["id"] and turn["deadline"] > clock, "本次发言已超时", 409)
                        active.pop("turn", None)
                        if action == "discuss" and actor != proposal.d["writer_id"] and value.get("suggestion"):
                            active.setdefault("alternatives", {})[actor] = {
                                "anchors": context["anchors"], "text": field(value["suggestion"], "建议写回文字", 4000)}
                    if action == "stance" and value.get("text") and active["round_messages"].get(actor, 0) < 2:
                        proposal.perform({"action": "discuss", "issue_id": active["id"], "text": value["text"]}, actor, clock)
                    proposal.perform({**value, "issue_id": active["id"], "version": version}, actor, clock)
                else:
                    require("option_id" in value, "缺少选票字段")
                    proposal.perform({"action": "vote", "vote_id": target["vote_id"], "option_id": value["option_id"]}, actor, clock)
                proposal.d["activity"][job["slot"]].update(state="complete", finished_at=now(), retry_at=None)
                self.save(db, proposal)
        except ModelTransientError as error:
            self.defer(proposal_id, job, error)
        except (ApiError, VoteError, ModelError, ValueError, TypeError) as error:
            self.finish(proposal_id, job, "failed", str(error))
        except Exception as error:
            self.finish(proposal_id, job, "failed", f"模型协作任务失败（{type(error).__name__}）")

    def auto_issue_jobs(self, proposal, roster, retry=False):
        issue = proposal.active_issue(proposal.d["active_issue_id"])
        writer = proposal.d["writer_id"]
        notes = proposal.issue_notes(issue)
        challengers = [actor for actor in proposal.issue_voters(issue) if actor != writer]
        edit = issue["proposal"]
        counts = issue["round_messages"]
        window = issue.get("window_id")
        prefix = f"issue:{proposal.phase}:{issue['id']}:{window}:"

        def available(actor, stage):
            job = proposal.d["activity"].get(f"{prefix}{stage}:{actor}", {})
            return not job.get("timed_out")

        if edit:
            stage = f"stance:{edit['version']}"
            actor = next((identity for identity in [*challengers, writer]
                          if identity != OWNER and identity not in issue["stances"] and available(identity, stage)), None)
            allowed = {"stance"}
            prompt = ('独立对这一版拟处理文本表态。返回 {"action":"stance","stance":"agree、disagree 或 unsure","text":"理由"}。')
            if actor is None and (OWNER not in edit["voters"] or OWNER in issue["stances"]):
                if not retry:
                    proposal.close_issue(issue, time())
                return []
        else:
            # Each challenger sees the previous turns. After a writer clarification they may respond once more.
            actor = next((identity for identity in challengers if identity != OWNER
                          and counts.get(identity, 0) <= counts.get(writer, 0) and counts.get(identity, 0) < 2
                          and available(identity, f"turn:{counts.get(identity, 0)}")), writer)
            stage = f"turn:{counts.get(actor, 0)}"
            if not available(actor, stage):
                if not retry:
                    proposal.close_issue(issue, time())
                return []
            if actor == writer:
                allowed = {"propose"} if counts.get(writer, 0) else {"propose", "discuss"}
                prompt = ('回应质疑方最新意见。返回 {"action":"propose","kind":"replace、append、delete、keep 或 defer",'
                          '"text":"完整替换句或追加内容","basis":"依据"}。keep 表示拒绝质疑并升级分歧；defer 的依据须列明缺什么、影响哪个决定。'
                          '如果尚未澄清并且这是首次回合，可以返回 {"action":"discuss","text":"对具体质疑的回应"}。')
            else:
                allowed = {"discuss"}
                prompt = ('你是本议题的质疑方，请回应已经出现的发言。返回 {"action":"discuss","text":"说明",'
                          '"suggestion":"可选的完整修订句"}。')
        if not actor or actor == OWNER:
            return []
        bot = roster.get(actor)
        slot = f"{prefix}{stage}:{actor}"
        previous = proposal.d["activity"].get(slot)
        if previous is not None and not self.retry_ready(previous, retry):
            return []
        if not bot or not bot.get("model_id"):
            if previous is None:
                self.claim(proposal, slot, actor)
                proposal.d["activity"][slot].update(state="failed", reason="参与 Bot 不在群内或未配置模型", finished_at=now())
            return []
        if self.actor_busy(proposal, actor, exclude_slot=slot):
            return []
        context = {"title": proposal.d["title"], "goal": proposal.d["goal"], "constraints": proposal.d["constraints"],
                   **issue_context(proposal, issue, notes, include_suggestions=not edit)}
        if any(note.get("span") for note in notes):
            prompt += " 分句范围使用 UTF-16 偏移。只改所选分句，完整替换句须保留范围之外的原文。"
        job = self.claim(proposal, slot, actor, reset_attempts=retry)
        target = {"type": "issue", "issue_id": issue["id"], "phase": proposal.phase, "window": window,
                  "version": edit["version"] if edit else None, "allowed": allowed, "stage": stage}
        return [(self.contribution_job, (proposal.d["id"], job, bot, prompt, context, target,
                                         proposal.d["phase_seconds"], proposal.d["deadline"]))]

    def auto_options(self, proposal, issue):
        options = [{"label": "保留原文", "kind": "keep",
                    "basis": (issue["proposal"] or {}).get("basis") or "保留当前版本"}]
        for index, row in enumerate(proposal.issue_notes(issue), 1):
            if row["suggestion"] and proposal.matches(row["anchors"]):
                options.append({"label": f"采纳意见 {index} 的修改", "kind": "replace", "text": row["suggestion"],
                                "basis": row["basis"], "sentence_ids": row["sentence_ids"]})
        for index, row in enumerate(issue.get("alternatives", {}).values(), 1):
            if proposal.matches(row["anchors"]):
                options.append({"label": f"采用讨论中的替代写法 {index}", "kind": "replace", "text": row["text"],
                                "basis": "质疑方在讨论中提交", "sentence_ids": [anchor["id"] for anchor in row["anchors"]]})
        edit = issue["proposal"]
        if edit and edit["kind"] not in {"keep", "defer"} and proposal.matches(edit["anchors"]):
            options.append({**edit, "label": "采纳主写修订", "sentence_ids": [row["id"] for row in edit["anchors"]]})
        valid = {}
        for option in options:
            try:
                checked = proposal.edit(option, issue)
            except ApiError:
                continue
            if checked["kind"] == "replace" and checked["text"] == "".join(row["text"] for row in checked["anchors"]):
                continue
            identity = (checked["kind"], checked["text"], tuple(row["id"] for row in checked["anchors"]))
            valid.setdefault(identity, option)
        return list(valid.values())[:8]

    def tick_auto(self, proposal_id, clock):
        jobs = []
        with self.ws.transaction(write=True) as db:
            proposal = self.read(db, proposal_id, required=False)
            if not proposal or not proposal.automatic or proposal.paused or proposal.phase == "published":
                return
            _, roster = self.room(db, proposal.d["group_id"])
            cleaned = cleanup_activity(proposal)
            history_count = len(proposal.d["history"])
            activity_count = len(proposal.d["activity"])
            phase = proposal.phase
            if phase == "draft":
                writer = proposal.d["writer_id"]
                draft_row = proposal.d["activity"].get("draft")
                if draft_row is None and not proposal.d["paragraphs"]:
                    bot = roster.get(writer)
                    job = self.claim(proposal, "draft", writer)
                    if bot and bot.get("model_id"):
                        jobs.append((self.draft_job, (proposal_id, job, bot)))
                    else:
                        proposal.d["activity"]["draft"].update(state="failed", reason="主写 Bot 未配置可用模型", finished_at=now())
                elif draft_row and self.retry_ready(draft_row, retry=False):
                    bot = roster.get(writer)
                    if bot and bot.get("model_id"):
                        job = self.claim(proposal, "draft", writer)
                        jobs.append((self.draft_job, (proposal_id, job, bot)))
                    else:
                        draft_row.update(state="failed", reason="主写 Bot 未配置可用模型", finished_at=now(), retry_at=None)
                if proposal.d["paragraphs"]:
                    jobs.extend(self.plan_model_jobs(proposal, roster, existing_only=True))
                    for paragraph in proposal.d["paragraphs"]:
                        jobs.extend(self.plan_model_jobs(proposal, roster, paragraph=paragraph, exclude={writer}))
            elif phase in {"reading", "review_collect"}:
                if proposal.due() is not None and proposal.due() > clock:
                    jobs = self.plan_model_jobs(proposal, roster)
            elif phase in {"discussion", "review"}:
                if not proposal.d["active_issue_id"]:
                    proposal.advance(clock)
                elif proposal.d["deadline"] > clock:
                    jobs = self.auto_issue_jobs(proposal, roster)
            elif phase == "frozen":
                vote = next((row for row in proposal.d["votes"] if row["status"] == "open"), None)
                if vote:
                    if vote["deadline"] > clock:
                        jobs = self.plan_model_jobs(proposal, roster, vote_id=vote["id"])
                else:
                    issue = next((row for row in proposal.d["issues"] if row["status"] == "ready_to_vote"), None)
                    if issue:
                        options = self.auto_options(proposal, issue)
                        if issue.get("discussion_anchors") and not proposal.matches(issue["discussion_anchors"]):
                            issue["status"] = "stale"
                        elif len(options) < 2:
                            issue.update(status="awaiting", close_reason="no_vote_options")
                        elif len(proposal.issue_voters(issue)) < 2:
                            issue.update(status="awaiting", close_reason="insufficient_voters")
                        else:
                            proposal.open_vote({"issue_id": issue["id"], "options": options}, clock)
                            jobs = self.plan_model_jobs(proposal, roster, vote_id=proposal.d["votes"][-1]["id"])
                        if issue["status"] != "voting":
                            proposal.audit("close_issue", issue_id=issue["id"], status=issue["status"],
                                           reason=issue.get("close_reason"))
            if jobs or cleaned or history_count != len(proposal.d["history"]) or activity_count != len(proposal.d["activity"]):
                self.save(db, proposal)
        for callback, args in jobs:
            self.submit(callback, *args)

    def cancel_turns(self, proposal_id=None):
        with self.turn_lock:
            if proposal_id is None:
                turns = [turn for group in self.turns.values() for turn in group]
            else:
                turns = list(self.turns.get(proposal_id, ()))
        for turn in turns:
            turn.stop()

    def model(self, proposal_id, bot, instruction, context, timeout):
        turn = ChatTurn("proposal:" + proposal_id)
        with self.turn_lock:
            self.turns.setdefault(proposal_id, set()).add(turn)
        try:
            raw = turn.run(
                self.ws.models.proposal_action,
                bot,
                instruction + "\n" + json.dumps(context, ensure_ascii=False, separators=(",", ":")),
                timeout,
            )
        except ModelInterrupted:
            raise ApiError("方案已暂停或讨论已中止", 409) from None
        finally:
            with self.turn_lock:
                group = self.turns.get(proposal_id)
                if group is not None:
                    group.discard(turn)
                    if not group:
                        self.turns.pop(proposal_id, None)
        if raw.startswith("\x60\x60\x60") and raw.endswith("\x60\x60\x60") and "\n" in raw:
            raw = raw[raw.find("\n") + 1:-3].strip()
        result = json.loads(raw)
        require(isinstance(result, dict), "模型未输出有效的 JSON 对象")
        return result

    def start(self):
        with self.ws.transaction(write=True) as db:
            for (payload,) in db.execute("SELECT payload FROM proposals WHERE phase<>'published'").fetchall():
                proposal = Proposal(json.loads(payload))
                changed = cleanup_activity(proposal)
                automatic = proposal.automatic
                for row in proposal.d["activity"].values():
                    state = row.get("state")
                    if state == "complete":
                        continue
                    attempts = int(row.get("attempts", 0))
                    if state == "running" and row.get("retry_at") is None:
                        if automatic and attempts < MAX_AUTO_ATTEMPTS:
                            row.update(retry_at=time(), reason="服务已重启，将自动继续", attempts=attempts)
                        else:
                            row.update(state="interrupted", reason="服务已重启，请按需继续", finished_at=now(), retry_at=None)
                        changed = True
                    elif automatic and state in {"failed", "interrupted"}:
                        if attempts < MAX_AUTO_ATTEMPTS and (state == "interrupted" or is_transient_reason(row.get("reason"))):
                            row.update(state="running", retry_at=time(), reason="服务重启后自动重试",
                                       attempts=attempts, finished_at=None)
                            changed = True
                if changed:
                    self.save(db, proposal)
        self.timer = Thread(target=self.run, name="proposal-deadlines", daemon=True)
        self.timer.start()

    def run(self):
        while not self.stopping.wait(.5):
            try:
                with self.ws.transaction() as db:
                    ids = [row[0] for row in db.execute("SELECT id FROM proposals WHERE due<=?", (time(),))]
                for proposal_id in ids:
                    self.expire_one(proposal_id, time())
                with self.ws.transaction() as db:
                    active = db.execute("SELECT id FROM proposals WHERE phase<>'published' "
                                        "AND json_extract(payload, '$.auto_advance') = 1").fetchall()
                for (proposal_id,) in active:
                    try:
                        self.tick_auto(proposal_id, time())
                    except (ApiError, VoteError):
                        # The group, membership or anchors may have changed since selection.
                        continue
            except Exception as error:
                print(f"方案截止处理失败（{type(error).__name__}）", flush=True)

    def close(self):
        self.stopping.set()
        self.cancel_turns()
        if self.timer:
            self.timer.join(timeout=2)
        self.pool.shutdown(wait=False, cancel_futures=True)

