"""Versioned collaborative proposals, with one transactional writer per workspace."""
import json
import re
from copy import deepcopy
from time import time
from uuid import uuid4

from api_fields import ApiError, now, text_field
from voting import FixedOptionBallot, utc

ROUTES = (
    ("GET", r"/api/groups/([\w-]+)/proposal", "for_group"),
    ("GET", r"/api/groups/([\w-]+)/proposals", "list_for_group"),
    ("POST", r"/api/groups/([\w-]+)/proposal", "create"),
    ("GET", r"/api/proposals/([a-f0-9]{32})", "get"),
    ("POST", r"/api/proposals/([a-f0-9]{32})/actions", "action"),
)
OWNER = "owner"
EDIT_KINDS = {"replace", "append", "delete", "keep", "defer"}
ISSUE_PHASES = {"discussion", "review"}
PENDING = {"queued", "awaiting", "disputed", "information_needed", "ready_to_vote", "unresolved", "stale"}


def require(ok, message, status=400):
    if not ok:
        raise ApiError(message, status)


def key():
    return uuid4().hex


def field(value, name, limit, optional=False):
    value = text_field(value, name, limit, optional=optional)
    require(not re.search(r"[\x00\ud800-\udfff]", value), f"{name}包含无效字符")
    return value


def entry(rows, identity, label):
    for row in rows:
        if row["id"] == identity:
            return row
    raise ApiError(f"找不到{label}", 404)


def unique_ids(raw, name, maximum):
    require(isinstance(raw, list) and 0 < len(raw) <= maximum
            and all(isinstance(item, str) for item in raw) and len(set(raw)) == len(raw),
            f"{name}须为不重复的有效编号列表")
    return raw


def sentences(text):
    ends = re.compile(r"(?:[。！？!?]+|\.(?=[ \t\r\n]|$))[”’」』）)】\]\"']*|\r?\n+")
    result = []
    start = 0
    for match in ends.finditer(text):
        segment = text[start:match.end()].strip()
        if segment:
            result.append(segment)
        start = match.end()
    if text[start:].strip():
        result.append(text[start:].strip())
    return result


def span_parts(text, start, end):
    raw = text.encode("utf-16-le")
    require(type(start) is int and type(end) is int and 0 <= start < end <= len(raw) // 2, "分句范围无效")
    try:
        return tuple(part.decode("utf-16-le") for part in (raw[:start*2], raw[start*2:end*2], raw[end*2:]))
    except UnicodeDecodeError:
        raise ApiError("分句范围切断了字符") from None


class Proposal:
    def __init__(self, data):
        self.d = data

    @property
    def phase(self):
        return self.d["phase"]

    @property
    def paused(self):
        return bool(self.d.get("paused", False))

    @property
    def voters(self):
        return [*self.d["member_ids"], *([OWNER] if self.d["include_owner"] else [])]

    def audit(self, action, actor=OWNER, **details):
        self.d["history"].append({"action": action, "actor_id": actor, "at": now(), **details})

    def phase_to(self, phase, clock, timed=False):
        self.d.update(phase=phase, deadline=clock + self.d["phase_seconds"] if timed else None,
                      active_issue_id=None)
        self.audit("phase", phase=phase)

    def sentence_rows(self):
        return [row for p in self.d["paragraphs"] for row in p["sentences"] if row["state"] == "active"]

    def anchors(self, ids):
        rows = {row["id"]: row for row in self.sentence_rows()}
        require(all(identity in rows for identity in ids), "目标句子已删除或无法定位", 409)
        return [{name: rows[identity][name] for name in ("id", "text", "version")} for identity in ids]

    def matches(self, anchors):
        try:
            return self.anchors([row["id"] for row in anchors]) == anchors
        except ApiError:
            return False

    def paragraph(self, text, actor):
        require(self.phase == "draft", "起草已结束", 409)
        paragraph = {"id": key(), "sentences": [
            {"id": key(), "text": part, "version": 1, "state": "active"}
            for part in sentences(field(text, "段落", 5000))]}
        require(len(self.d["paragraphs"]) < 100, "方案正文段落过多")
        self.d["paragraphs"].append(paragraph)
        self.d["body_revision"] += 1
        self.audit("paragraph", actor, paragraph_id=paragraph["id"], after=deepcopy(paragraph["sentences"]))
        return paragraph

    def mark_updated_annotations(self, changed, except_issue):
        for annotation in self.d["annotations"]:
            affected = changed.intersection(annotation["sentence_ids"])
            if affected and annotation["issue_id"] != except_issue and annotation["status"] != "needs_reanchor":
                active = {row["id"] for row in self.sentence_rows()}
                annotation["status"] = "stale" if affected <= active else "needs_reanchor"

    def replace_draft(self, payload, actor):
        require(self.phase == "draft", "已结束起草，请通过议题修改正文", 409)
        last = self.sentence_rows()
        row = entry(last, payload.get("sentence_id"), "句子")
        require(type(payload.get("version")) is int and payload["version"] == row["version"],
                "该句版本已变化", 409)
        text = field(payload.get("text"), "句子", 2500)
        require(len(sentences(text)) == 1, "替换单句时须只填写一句")
        before = dict(row)
        row.update(text=text, version=row["version"] + 1)
        self.d["body_revision"] += 1
        self.mark_updated_annotations({row["id"]}, None)
        self.audit("replace_draft", actor, before=[before], after=[dict(row)])

    @property
    def automatic(self):
        return self.d.get("auto_advance", False)

    def issue_notes(self, issue):
        ids = set(issue["annotation_ids"])
        if not ids and issue.get("reopens"):
            ids = set(entry(self.d["issues"], issue["reopens"], "原议题")["annotation_ids"])
        return [row for row in self.d["annotations"] if row["id"] in ids]

    def issue_voters(self, issue):
        if not self.automatic:
            return self.voters
        writer = self.d["writer_id"]
        authors = [row["author_id"] for row in self.issue_notes(issue)]
        eligible = set(self.voters)
        voters = [writer, *(actor for actor in authors if actor != OWNER and actor in eligible)]
        if self.d["include_owner"]:
            voters.append(OWNER)
        return list(dict.fromkeys(voters))

    def validate_span(self, span, anchors, suggestion):
        require(isinstance(span, dict) and len(anchors) == 1, "分句须绑定一个句子")
        anchor = anchors[0]
        require(span.get("sentence_id") == anchor["id"] and type(span.get("version")) is int
                and span["version"] == anchor["version"], "分句版本已变化", 409)
        start, end = span.get("start"), span.get("end")
        prefix, original, suffix = span_parts(anchor["text"], start, end)
        require(span.get("text") == original, "分句原文与锚点不符", 409)
        replacement = span.get("replacement")
        field(replacement, "分句修改稿", 4000)
        require((prefix + replacement + suffix).strip() == suggestion, "整句修改超出所选分句")
        return dict(sentence_id=anchor["id"], start=start, end=end, version=anchor["version"],
                    text=original, replacement=replacement)

    @staticmethod
    def note_scope(anchors, span):
        anchor_key = tuple(sorted((row["id"], row["version"]) for row in anchors))
        return anchor_key, (span["start"], span["end"]) if span else None

    def matching_issue(self, anchors, span, cycle, reopens=None):
        scope = self.note_scope(anchors, span)
        matching_ids = {row["issue_id"] for row in self.d["annotations"] if row["status"] == "open"
                        and self.note_scope(row["anchors"], row.get("span")) == scope}
        return next((issue for issue in reversed(self.d["issues"]) if issue["id"] in matching_ids
                     and issue["cycle"] == cycle and issue["status"] in {"queued", "discussing"}
                     and not issue["proposal"] and (reopens is None or issue.get("reopens") == reopens)), None)

    def refresh_discussion_jobs(self, issue):
        if issue["id"] != self.d["active_issue_id"]:
            return
        prefix = f"issue:{self.phase}:{issue['id']}:{issue.get('window_id')}:"
        for slot, job in self.d["activity"].items():
            if slot.startswith(prefix) and job["state"] in {"running", "failed", "interrupted"}:
                job.update(state="complete", reason="收到同一范围的新意见，已更新讨论上下文", finished_at=now(), retry_at=None)
        issue["window_id"] = key()
        issue.pop("turn", None)

    def note(self, payload, actor, clock):
        ids = unique_ids(payload.get("sentence_ids"), "关联句子", 20)
        anchors = self.anchors(ids)
        kind = payload.get("kind")
        require(kind in ("addition", "challenge"), "注释类型必须为补充或质疑")
        text = field(payload.get("text"), "注释", 2000)
        basis = field(payload.get("basis"), "依据", 2000)
        suggestion = field(payload.get("suggestion"), "建议写法", 4000, optional=True)
        supplied = payload.get("anchors")
        if supplied is not None:
            require(supplied == anchors, "注释所依据的正文已更新，请重读后提交", 409)
        span = self.validate_span(payload["span"], anchors, suggestion) if payload.get("span") is not None else None
        original = entry(self.d["issues"], payload["issue_id"], "议题") if payload.get("issue_id") else None
        scope = {"review_collect": "review", "review": "backlog", "frozen": "backlog", "published": "backlog"}
        cycle = scope.get(self.phase, "initial")
        closed_status = {"tentative", "resolved", "decided", "awaiting", "disputed", "information_needed", "stale"}
        shared = self.matching_issue(anchors, span, cycle) if self.automatic and not original else None
        if not original and not shared and self.phase == "discussion":
            settled = [issue for issue in self.d["issues"] if issue["status"] in closed_status
                       and set(ids).intersection(issue["sentence_ids"])]
            if self.automatic:
                settled.extend(issue for issue in self.d["issues"] if issue["status"] == "discussing"
                               and issue["proposal"] and set(ids).intersection(issue["sentence_ids"]))
            if settled:
                cycle = "review"
                if self.automatic:
                    shared = self.matching_issue(anchors, span, cycle)
                if not shared and len(settled) == 1 and set(ids) <= set(settled[0]["sentence_ids"]):
                    original = settled[0]
        if shared:
            issue = shared
        elif original:
            require(set(ids) <= set(original["sentence_ids"]), "注释超出该议题关联句子")
            if original["status"] in closed_status:
                if cycle != "backlog":
                    cycle = "review"
                field(payload.get("new_problem", basis), "此前未覆盖的新增问题", 2000)
                issue = (self.matching_issue(anchors, span, cycle, original["id"]) if self.automatic else None) or self.make_issue(
                    ids, text, cycle, reopens=original["id"])
            elif self.automatic:
                if original.get("proposal") and self.phase == "discussion":
                    cycle = "review"
                matched = self.matching_issue(anchors, span, cycle, original["id"])
                original_scope = self.matching_issue(anchors, span, cycle)
                issue = matched or (original if original_scope is original else None)
                if not issue:
                    issue = self.make_issue(ids, text, cycle, reopens=original["id"])
            elif (original["id"] == self.d["active_issue_id"] and original["status"] == "discussing"
                  or cycle == original["cycle"] and original["status"] == "queued"):
                issue = original
            else:
                issue = self.make_issue(ids, text, cycle, reopens=original["id"])
        else:
            issue = self.make_issue(ids, text, cycle)
        annotation = {"id": key(), "author_id": actor, "sentence_ids": ids, "anchors": anchors,
                      "kind": kind, "text": text, "basis": basis, "suggestion": suggestion,
                      "issue_id": issue["id"], "cycle": issue["cycle"], "status": "open", "at": now()}
        if span:
            annotation["span"] = span
        if original and issue.get("reopens"):
            annotation["new_problem"] = payload.get("new_problem") or basis
        if self.automatic and issue["annotation_ids"]:
            self.refresh_discussion_jobs(issue)
        issue["annotation_ids"].append(annotation["id"])
        self.d["annotations"].append(annotation)
        self.audit("annotate", actor, annotation_id=annotation["id"], issue_id=issue["id"])
        if self.phase == "discussion" and cycle == "initial" and not self.d["active_issue_id"]:
            self.start_next(clock)
        return annotation

    def make_issue(self, ids, title, cycle, **extra):
        require(len(self.d["issues"]) < 300, "本方案议题数量已达上限")
        issue = {"id": key(), "title": title[:100], "sentence_ids": list(ids), "annotation_ids": [],
                 "status": "queued", "cycle": cycle, "proposal": None, "stances": {}, "messages": [],
                 "depends_on": [], "blocking": False, "options": [], "attempts": 0, **extra}
        self.d["issues"].append(issue)
        return issue

    def active_issue(self, identity):
        require(self.phase in ISSUE_PHASES and identity == self.d["active_issue_id"] and identity,
                "当前没有这个讨论窗口", 409)
        return entry(self.d["issues"], identity, "议题")

    def start_next(self, clock):
        cycle = "review" if self.phase == "review" else "initial"
        queue = self.d.get("queue", [])
        if cycle == "initial":
            queue.extend(issue["id"] for issue in self.d["issues"]
                         if issue["cycle"] == cycle and issue["status"] == "queued" and issue["id"] not in queue)
        issues = {issue["id"]: issue for issue in self.d["issues"]}
        issue = None
        for identity in queue:
            candidate = issues[identity]
            if candidate["status"] != "queued":
                continue
            try:
                candidate["discussion_anchors"] = self.anchors(candidate["sentence_ids"])
            except ApiError:
                candidate["status"] = "stale"
                self.audit("needs_reanchor", issue_id=candidate["id"])
                continue
            issue = candidate
            break
        if not issue:
            self.d.update(active_issue_id=None, deadline=None)
            return
        issue.update(status="discussing", attempts=0, round_messages={}, window_id=key())
        issue.pop("turn", None)
        issue.pop("close_reason", None)
        windows = 4 if self.automatic else 1
        self.d.update(active_issue_id=issue["id"], deadline=clock + windows * self.d["phase_seconds"])
        self.audit("open_issue", issue_id=issue["id"], cycle=cycle)

    def ordered(self, issues):
        order = {row["id"]: i for i, row in enumerate(self.sentence_rows())}
        return [row["id"] for row in sorted(issues, key=lambda row: min(
            (order.get(identity, len(order)) for identity in row["sentence_ids"]), default=len(order)))]

    def start_discussion(self, clock):
        self.phase_to("discussion", clock)
        self.d["queue"] = self.ordered([row for row in self.d["issues"] if row["cycle"] == "initial"])
        self.start_next(clock)

    def start_review(self, clock):
        self.phase_to("review", clock)
        candidates = []
        for issue in self.d["issues"]:
            if issue["cycle"] == "backlog" or issue["status"] not in {"queued", "awaiting", "disputed", "information_needed", "stale"}:
                continue
            if self.automatic and issue["status"] not in {"queued", "disputed"}:
                continue
            if self.automatic and issue.get("writer_rejected"):
                issue.update(cycle="review", status="ready_to_vote")
                continue
            issue.update(cycle="review", status="queued", stances={})
            if issue["proposal"]:
                if self.matches(issue["proposal"]["anchors"]):
                    issue["proposal"]["version"] += 1
                    issue["proposal"]["voters"] = self.issue_voters(issue)
                    issue["proposal_version"] = issue["proposal"]["version"]
                    self.audit("review_proposal", issue_id=issue["id"], proposal=deepcopy(issue["proposal"]))
                else:
                    issue["proposal_version"] = issue["proposal"]["version"]
                    issue["proposal"] = None
            candidates.append(issue)
        self.d["queue"] = self.ordered(candidates)
        self.audit("freeze_review", issue_ids=self.d["queue"][:])
        self.start_next(clock)

    def advance(self, clock):
        if self.phase == "reading":
            self.start_discussion(clock)
        elif self.phase == "discussion":
            require(not self.d["active_issue_id"], "请先处理当前议题", 409)
            self.phase_to("review_collect", clock, timed=True)
        elif self.phase == "review_collect":
            self.start_review(clock)
        elif self.phase == "review":
            require(not self.d["active_issue_id"], "请先处理当前复核议题", 409)
            for issue in self.d["issues"]:
                if issue["status"] == "tentative" and not any(
                    row.get("reopens") == issue["id"] and row["cycle"] == "review"
                    and row["status"] not in {"resolved", "decided", "merged"} for row in self.d["issues"]
                ):
                    self.resolve(issue, "resolved")
            self.phase_to("frozen", clock)
            self.d["frozen_body_revision"] = self.d["body_revision"]
        else:
            raise ApiError("当前阶段无法推进", 409)

    def edit(self, payload, issue):
        kind = payload.get("kind")
        require(isinstance(kind, str) and kind in EDIT_KINDS, "未知处理方式")
        text = field(payload.get("text"), "拟写回正文", 5000, optional=kind not in {"replace", "append"})
        require(kind in {"replace", "append"} or not text, "此处理方式不接受写回正文")
        ids = payload.get("sentence_ids", issue["sentence_ids"])
        ids = unique_ids(ids, "拟处理句子", 20)
        require(set(ids) <= set(issue["sentence_ids"]), "写回位置超出议题范围")
        anchors = self.anchors(ids)
        if kind in {"replace", "delete"}:
            order = [row["id"] for row in self.sentence_rows()]
            indices = sorted(order.index(identity) for identity in ids)
            require(indices == list(range(indices[0], indices[-1] + 1)), "替换或删除须选择连续句子")
            anchors = self.anchors([order[index] for index in indices])
        notes = self.issue_notes(issue) if self.automatic else []
        spans = [row["span"] for row in notes if row.get("span")]
        if notes and len(spans) == len(notes) and len({(r["sentence_id"], r["start"], r["end"], r["version"]) for r in spans}) == 1:
            span = spans[0]
            require(kind in {"replace", "keep", "defer"} and [row["id"] for row in anchors] == [span["sentence_id"]],
                    "该议题只允许修改所选分句")
            require(anchors[0]["version"] == span["version"], "分句锚点需要重新确认", 409)
            if kind == "replace":
                prefix, _, suffix = span_parts(anchors[0]["text"], span["start"], span["end"])
                require(text.startswith(prefix) and text.endswith(suffix) and len(text) > len(prefix) + len(suffix)
                        and len(sentences(text)) == 1, "写回必须保留分句之外的原文")
        return {"kind": kind, "text": text, "basis": field(payload.get("basis"), "处理依据", 2500),
                "anchors": anchors}

    def propose(self, payload, issue, actor, clock):
        require(actor == OWNER or actor in self.d["member_ids"], "当前成员没有提议权", 403)
        require(issue["attempts"] < 3, "本轮处理文本已达到修订次数上限", 409)
        edit = self.edit(payload, issue)
        previous = issue["proposal"]
        require(not previous or any(edit[name] != previous[name] for name in edit), "处理文本未变化")
        issue["attempts"] += 1
        version = max(issue.get("proposal_version", 0), previous["version"] if previous else 0) + 1
        edit.update(version=version, author_id=actor, voters=self.issue_voters(issue))
        issue.update(proposal=edit, proposal_version=version, stances={})
        previous_turn = issue.pop("turn", None)
        if previous_turn:
            job = self.d["activity"].get(previous_turn["slot"])
            if job and job["id"] == previous_turn["job_id"] and job["state"] != "complete":
                job.update(state="complete", superseded=True, retry_at=None, finished_at=now())
        self.audit("propose", actor, issue_id=issue["id"], proposal=deepcopy(edit))
        if self.automatic and actor == self.d["writer_id"] and edit["kind"] == "keep":
            self.reject(issue, clock)
        elif self.automatic and actor == self.d["writer_id"]:
            self.stance({"version": version, "stance": "agree"}, issue, actor, clock, implicit=True)

    def reject(self, issue, clock):
        issue["writer_rejected"] = True
        issue.pop("turn", None)
        issue["status"] = "disputed" if self.phase == "discussion" else "ready_to_vote"
        self.audit("close_issue", issue_id=issue["id"], status=issue["status"])
        self.d["active_issue_id"] = None
        self.start_next(clock)

    def stance(self, payload, issue, actor, clock, *, implicit=False):
        edit = issue["proposal"]
        require(edit and type(payload.get("version")) is int and payload["version"] == edit["version"],
                "拟处理文本版本已变化", 409)
        require(actor in edit["voters"], "当前成员无正式表态权", 403)
        require(self.matches(edit["anchors"]), "处理文本对应的正文已变化，请重新拟定", 409)
        stance = payload.get("stance")
        require(stance in ("agree", "disagree", "unsure"), "无效的表态")
        issue["stances"][actor] = {"version": edit["version"], "stance": stance, "at": now()}
        self.audit("stance", actor, issue_id=issue["id"], version=edit["version"], stance=stance, implicit=implicit)
        agreed = all(issue["stances"].get(member, {}).get("stance") == "agree" for member in edit["voters"])
        all_responded = all(member in issue["stances"] for member in edit["voters"])
        if agreed or (self.automatic and all_responded):
            self.close_issue(issue, clock)

    def resolve(self, issue, status):
        issue["status"] = status
        issue.pop("close_reason", None)
        for annotation in self.d["annotations"]:
            if annotation["issue_id"] == issue["id"]:
                annotation["status"] = "resolved"
        if issue.get("reopens"):
            parent = entry(self.d["issues"], issue["reopens"], "原议题")
            if parent["status"] in {"queued", "tentative", "unresolved", "information_needed", "ready_to_vote", "stale"}:
                parent["status"] = "resolved"
                parent.pop("close_reason", None)

    def apply(self, issue, edit, actor, *, vote_id=None):
        require(self.matches(edit["anchors"]), "目标正文已变化，须重新确认", 409)
        kind = edit["kind"]
        before = deepcopy(edit["anchors"])
        after = []
        if kind in {"replace", "append", "delete"}:
            anchor_ids = [row["id"] for row in before]
            pivot = anchor_ids[-1] if kind == "append" else anchor_ids[0]
            fresh = [{"id": key(), "text": part, "version": 1, "state": "active"}
                     for part in sentences(edit["text"])] if kind != "delete" else []
            for p in self.d["paragraphs"]:
                update = []
                for row in p["sentences"]:
                    identity = row["id"]
                    if kind == "append" and identity == pivot:
                        row["version"] += 1
                        update.extend([row, *fresh])
                        after.extend([row, *fresh])
                    elif kind == "replace" and identity == pivot:
                        row.update(text=fresh[0]["text"], version=row["version"] + 1)
                        update.extend([row, *fresh[1:]])
                        after.extend([row, *fresh[1:]])
                    elif kind in {"replace", "delete"} and identity in anchor_ids:
                        row.update(state="deleted", version=row["version"] + 1)
                        update.append(row)
                    else:
                        update.append(row)
                p["sentences"] = update
            self.mark_updated_annotations(set(anchor_ids) if kind != "append" else {pivot}, issue["id"])
            self.d["body_revision"] += 1
        self.audit("write_back", actor, issue_id=issue["id"], vote_id=vote_id, proposal_version=edit.get("version"),
                   kind=kind, basis=edit["basis"], before=before, after=deepcopy(after))

    def close_issue(self, issue, clock):
        edit = issue["proposal"]
        agreed = bool(edit) and all(issue["stances"].get(member, {}).get("stance") == "agree" for member in edit["voters"])
        if agreed and edit["kind"] != "defer" and self.matches(edit["anchors"]):
            self.apply(issue, edit, edit["author_id"])
            self.resolve(issue, "tentative" if self.phase == "discussion" else "resolved")
        elif agreed and edit["kind"] == "defer":
            issue.update(status="information_needed", close_reason="missing_material")
        elif any(row["stance"] == "disagree" for row in issue["stances"].values()):
            issue["status"] = "disputed" if self.phase == "discussion" else "ready_to_vote"
        elif self.automatic:
            if edit and not self.matches(edit["anchors"]):
                issue.update(status="stale", close_reason="stale_anchor")
            elif not edit:
                issue.update(status="awaiting", close_reason="no_draft")
            else:
                missing = any(member not in issue["stances"] for member in edit["voters"])
                issue.update(status="awaiting", close_reason="missing_stances" if missing else "unconfirmed")
        else:
            issue["status"] = "awaiting" if self.phase == "discussion" else "information_needed"
        issue.pop("turn", None)
        self.audit("close_issue", issue_id=issue["id"], status=issue["status"], reason=issue.get("close_reason"))
        self.d["active_issue_id"] = None
        self.start_next(clock)

    def merge(self, payload, actor):
        target = entry(self.d["issues"], payload.get("issue_id"), "保留议题")
        source = entry(self.d["issues"], payload.get("source_issue_id"), "被合并议题")
        require(target is not source and target["cycle"] == source["cycle"]
                and target["status"] == source["status"] == "queued"
                and self.phase in {"draft", "reading", "discussion", "review_collect"}, "只能合并冻结前同批待讨论议题", 409)
        target["sentence_ids"] = list(dict.fromkeys(target["sentence_ids"] + source["sentence_ids"]))
        target["annotation_ids"].extend(source["annotation_ids"])
        target["blocking"] = target["blocking"] or source["blocking"]
        for row in self.d["annotations"]:
            if row["issue_id"] == source["id"]:
                row["issue_id"] = target["id"]
        source.update(status="merged", merged_into=target["id"])
        self.audit("merge", actor, issue_id=target["id"], source_issue_id=source["id"])

    def open_vote(self, payload, clock):
        require(self.phase == "frozen", "先冻结正文与复核清单", 409)
        issue = entry(self.d["issues"], payload.get("issue_id"), "分歧议题")
        require(issue["status"] == "ready_to_vote", "只有完成复核的未解决分歧可发起投票", 409)
        require(not issue.get("discussion_anchors") or self.matches(issue["discussion_anchors"]),
                "分歧对应的正文已更新，请先重开并确认相关文本", 409)
        dependencies = payload.get("depends_on") or []
        if dependencies:
            dependencies = unique_ids(dependencies, "依赖议题", 20)
        require(issue["id"] not in dependencies, "不能依赖自身")
        require(all(entry(self.d["issues"], identity, "依赖议题")["status"] in {"resolved", "decided"} for identity in dependencies),
                "请先处理依赖议题", 409)
        options = payload.get("options")
        require(isinstance(options, list) and 2 <= len(options) <= 8 and all(isinstance(option, dict) for option in options),
                "固定选项投票须提供 2 至 8 个选项")
        choices = []
        for option in options:
            edit = self.edit(option, issue)
            require(edit["kind"] != "defer", "信息不足应留待确认")
            choices.append({"id": key(), "label": field(option.get("label"), "选项标题", 100), **edit})
        require(len({(row["kind"], row["text"], tuple(a["id"] for a in row["anchors"])) for row in choices}) == len(choices),
                "选项不能重复")
        anchors = {row["id"] for option in choices for row in option["anchors"]}
        for vote in self.d["votes"]:
            if vote["status"] == "open":
                other = {row["id"] for option in vote["options"] for row in option["anchors"]}
                require(not anchors & other, "与进行中的投票作用于同一句子，请先处理已有投票", 409)
        vote = FixedOptionBallot.create(issue["id"], choices, self.issue_voters(issue), clock + self.d["phase_seconds"])
        self.d["votes"].append(vote)
        issue.update(status="voting", depends_on=dependencies, options=deepcopy(choices), vote_id=vote["id"])
        self.audit("open_vote", issue_id=issue["id"], vote_id=vote["id"])

    def vote(self, payload, actor, clock):
        vote = entry(self.d["votes"], payload.get("vote_id"), "分歧投票")
        require("option_id" in payload, "请选择固定选项或明确弃权")
        if not FixedOptionBallot.cast(vote, actor, payload["option_id"], clock):
            return
        self.audit("vote", actor, issue_id=vote["issue_id"], vote_id=vote["id"], option_id=payload.get("option_id"))
        if len(vote["ballots"]) == len(vote["voters"]):
            self.close_vote(vote)

    def close_vote(self, vote):
        FixedOptionBallot.close(vote)
        issue = entry(self.d["issues"], vote["issue_id"], "议题")
        if vote["winner_id"]:
            edit = entry(vote["options"], vote["winner_id"], "获胜选项")
            if self.matches(edit["anchors"]):
                self.apply(issue, edit, "system", vote_id=vote["id"])
                self.resolve(issue, "decided")
            else:
                issue["status"] = "stale"
        else:
            issue["status"] = "unresolved"
        self.audit("close_vote", issue_id=issue["id"], vote_id=vote["id"], status=issue["status"])

    def active_turn(self):
        issue_id = self.d["active_issue_id"]
        return entry(self.d["issues"], issue_id, "议题").get("turn") if issue_id else None

    def expire_turn(self, clock):
        turn = self.active_turn()
        if not turn or turn["deadline"] > clock or turn.get("expired"):
            return
        turn["expired"] = True
        job = self.d["activity"].get(turn["slot"])
        if job and job["id"] == turn["job_id"]:
            job.update(state="complete", timed_out=True, reason="本次发言已超时", retry_at=None, finished_at=now())
        self.audit("turn_timeout", issue_id=self.d["active_issue_id"], member_id=turn["actor_id"], stage=turn["stage"])

    def expire(self, clock):
        if self.paused:
            return
        self.expire_turn(clock)
        deadline = self.d["deadline"]
        if deadline is not None and deadline <= clock:
            if self.phase in {"reading", "review_collect"}:
                self.advance(clock)
            elif self.d["active_issue_id"]:
                self.close_issue(self.active_issue(self.d["active_issue_id"]), clock)
        for vote in self.d["votes"]:
            if vote["status"] == "open" and vote["deadline"] <= clock:
                self.close_vote(vote)

    def publish(self, clock):
        require(self.phase == "frozen", "复核收口后才能发布", 409)
        require(not any(vote["status"] == "open" for vote in self.d["votes"]), "仍有投票进行中", 409)
        require(not self.automatic or not any(row["status"] == "ready_to_vote" for row in self.d["issues"]),
                "仍有分歧等待自动发起投票", 409)
        blocked = [row["id"] for row in self.d["issues"] if row["blocking"]
                   and row["status"] not in {"resolved", "decided", "merged"}]
        require(not blocked, "请先解决阻断发布的议题", 409)
        self.phase_to("published", clock)
        self.d["published_at"] = now()
        for job in self.d["activity"].values():
            if job["state"] == "running":
                job.update(state="interrupted", reason="方案已发布", finished_at=self.d["published_at"])
        self.audit("publish", paragraphs=deepcopy(self.d["paragraphs"]),
                   pending=[row["id"] for row in self.d["issues"] if row["status"] in PENDING])

    def pause(self, clock):
        require(not self.paused, "方案已经暂停", 409)
        require(self.phase != "published", "已发布的方案无需暂停", 409)
        self.d["paused"] = True
        self.d["paused_at"] = clock
        # Running jobs are invalidated; their late responses are rejected by checked_job.
        for slot, row in list(self.d["activity"].items()):
            if row.get("state") == "running":
                del self.d["activity"][slot]
        if self.d.get("active_issue_id"):
            issue = entry(self.d["issues"], self.d["active_issue_id"], "议题")
            issue.pop("turn", None)
        self.audit("pause", phase=self.phase)

    def resume(self, clock):
        require(self.paused, "方案没有暂停", 409)
        paused_at = self.d.get("paused_at")
        elapsed = max(0.0, clock - float(paused_at)) if isinstance(paused_at, (int, float)) else 0.0
        if self.d.get("deadline") is not None:
            self.d["deadline"] += elapsed
        for vote in self.d["votes"]:
            if vote["status"] == "open":
                vote["deadline"] += elapsed
        self.d["paused"] = False
        self.d["paused_at"] = None
        self.audit("resume", phase=self.phase, paused_seconds=round(elapsed, 3))

    def reopen(self, payload, clock):
        require(self.phase in {"frozen", "published"} and not any(row["status"] == "open" for row in self.d["votes"]),
                "请在没有进行中投票的收口阶段重开", 409)
        issue = entry(self.d["issues"], payload.get("issue_id"), "议题")
        require(issue["status"] not in {"merged", "voting"}, "该议题当前不能重开", 409)
        reason = field(payload.get("reason"), "重开理由", 2000)
        ids = unique_ids(payload["sentence_ids"], "重新定位的句子", 20) if "sentence_ids" in payload else issue["sentence_ids"]
        self.anchors(ids)
        reopened = self.make_issue(ids, issue["title"], "review", reopens=issue["id"])
        reopened["blocking"] = issue["blocking"]
        self.phase_to("review", clock)
        self.d["queue"] = [reopened["id"]]
        self.audit("reopen", issue_id=reopened["id"], original_issue_id=issue["id"], reason=reason)
        self.start_next(clock)

    def perform(self, payload, actor, clock):
        name = payload.get("action")
        require(isinstance(name, str), "缺少方案动作")
        require(actor == OWNER or actor in self.d["member_ids"], "当前 Bot 未参加这个方案", 403)
        if self.paused and name not in {"pause", "resume"}:
            require(False, "方案已暂停，请先继续方案", 409)
        if name == "paragraph":
            require(actor in {OWNER, self.d["writer_id"]}, "只有主写人可编辑正文", 403)
            return self.paragraph(payload.get("text"), actor)
        if name == "replace_draft":
            require(actor in {OWNER, self.d["writer_id"]}, "只有主写人可编辑正文", 403)
            self.replace_draft(payload, actor)
        elif name == "finish_draft":
            require(actor in {OWNER, self.d["writer_id"]}, "只有主写人可结束起草", 403)
            require(self.phase == "draft" and self.sentence_rows(), "至少完成一段正文", 409)
            self.phase_to("reading", clock, timed=True)
        elif name == "annotate":
            self.note(payload, actor, clock)
        elif name == "reanchor":
            original = entry(self.d["annotations"], payload.get("annotation_id"), "注释")
            require(original["author_id"] == actor, "只有注释作者可以重新定位", 403)
            require(original["status"] in {"stale", "needs_reanchor"}, "当前注释无需重新定位", 409)
            new = self.note({"sentence_ids": payload.get("sentence_ids"), "kind": original["kind"],
                             "text": original["text"], "basis": original["basis"],
                             "suggestion": original["suggestion"]}, actor, clock)
            original.update(status="reanchored", successor_id=new["id"])
            new["previous_annotation_id"] = original["id"]
            self.audit("reanchor", actor, annotation_id=original["id"], successor_id=new["id"])
        elif name in {"discuss", "propose", "stance", "close_issue"}:
            issue = self.active_issue(payload.get("issue_id"))
            if self.automatic and actor != OWNER:
                require(actor in self.issue_voters(issue), "只有本议题相关成员可参与讨论", 403)
                if name == "propose":
                    require(actor == self.d["writer_id"], "只有主写 Bot 可提交处理文本", 403)
            if name == "discuss":
                messages = issue["round_messages"]
                require(messages.get(actor, 0) < 2, "当前讨论窗口的发言名额已用完", 409)
                issue["messages"].append({"author_id": actor, "text": field(payload.get("text"), "讨论内容", 3000), "at": now()})
                messages[actor] = messages.get(actor, 0) + 1
                self.audit("discuss", actor, issue_id=issue["id"])
            elif name == "propose":
                self.propose(payload, issue, actor, clock)
            elif name == "stance":
                self.stance(payload, issue, actor, clock)
            else:
                require(actor == OWNER, "只有用户可提前关闭讨论", 403)
                self.close_issue(issue, clock)
        elif name == "vote":
            self.vote(payload, actor, clock)
        elif name == "merge":
            require(actor in {OWNER, self.d["writer_id"]}, "只有用户和主写人可以合并议题", 403)
            self.merge(payload, actor)
        else:
            require(actor == OWNER, "该操作只允许用户执行", 403)
            if name == "advance":
                self.advance(clock)
            elif name == "open_vote":
                self.open_vote(payload, clock)
            elif name == "mark_blocking":
                issue = entry(self.d["issues"], payload.get("issue_id"), "议题")
                require(type(payload.get("blocking")) is bool, "阻断标记须为布尔值")
                issue["blocking"] = payload["blocking"]
                self.audit(name, actor, issue_id=issue["id"], blocking=issue["blocking"])
            elif name == "publish":
                self.publish(clock)
            elif name == "pause":
                self.pause(clock)
            elif name == "resume":
                self.resume(clock)
            elif name == "reopen":
                self.reopen(payload, clock)
            elif name == "change_writer":
                writer = payload.get("writer_id")
                require(writer in self.d["member_ids"], "主写人必须来自当前参与成员")
                self.d["writer_id"] = writer
                self.audit(name, actor, writer_id=writer)
            else:
                raise ApiError("未知方案操作", 404)

    def due(self):
        if self.paused:
            return None
        deadlines = [self.d["deadline"]] if self.d["deadline"] is not None else []
        turn = self.active_turn()
        if turn and not turn.get("expired"):
            deadlines.append(turn["deadline"])
        deadlines += [vote["deadline"] for vote in self.d["votes"] if vote["status"] == "open"]
        return min(deadlines) if deadlines else None

    def public(self):
        result = deepcopy(self.d)
        result.pop("queue", None)
        result["auto_advance"] = self.automatic
        result["paused"] = self.paused
        result["paused_at"] = utc(result.get("paused_at"))
        result["deadline"] = utc(result["deadline"])
        for issue in result["issues"]:
            if (turn := issue.get("turn")):
                turn["deadline"] = utc(turn["deadline"])
        for vote in result["votes"]:
            vote["deadline"] = utc(vote["deadline"])
        return result

