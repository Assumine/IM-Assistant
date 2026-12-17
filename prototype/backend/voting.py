import json
import random
import re
import secrets
import sys
from datetime import datetime, timezone
from difflib import SequenceMatcher
from threading import Event, Lock, Thread
from time import time
from uuid import NAMESPACE_URL, uuid4, uuid5

import group_chapters
from models import ModelError, context_excerpt


PARTICIPANT_COUNT = 4
MAX_CHALLENGES = 3
MAX_CONCLUSION_LENGTH = 50
MAX_RESULT_ITEMS = 6

PHASES = (
    "submission", "abstention_1", "ballot_1", "challenge", "challenge_review",
    "reply", "reply_review", "campaign", "campaign_review", "abstention_2", "ballot_2", "complete",
)
VERSIONED_PHASES = (
    "draft", "quality_review", "quality_correction", "abstention_1", "ballot_1", "challenge",
    "reply", "revision", "campaign", "campaign_review", "abstention_2", "ballot_2", "complete",
)
PRIVATE_PHASES = {"draft", "quality_review", "quality_correction"}
EDITABLE_PHASES = {"draft", "quality_correction", "revision"}
VERSIONED_CONCLUSION_LENGTH = 100
CLAUSES = {
    "challenge": {"C1": "借质疑宣传自己的条目", "C2": "借质疑请求投票", "C3": "无关贬损"},
    "reply": {"R1": "在回复中附加自我拉票", "R2": "在回复中请求改票"},
    "campaign": {"P1": "通过贬损其他条目争取支持"},
}


class VoteError(Exception):
    def __init__(self, message, status=400):
        super().__init__(message)
        self.status = status

    def payload(self):
        return {"error": str(self)}


def require(condition, message, status=400):
    if not condition:
        raise VoteError(message, status)


def fields(value, required, optional=()):
    require(isinstance(value, dict) and set(required) <= value.keys() <= (set(required) | set(optional)),
            "提交字段不符合当前阶段")


def words(value, limit):
    require(isinstance(value, str) and 0 < len(value.strip()) <= limit
            and not re.search(r"[\x00\ud800-\udfff]", value),
            f"文本必须为 1 至 {limit} 字")
    return value.strip()


def entries(value, limit):
    require(isinstance(value, list) and len(value) <= limit, f"最多提交 {limit} 项")
    return value


def unique_choices(value, choices, limit):
    selected = entries(value, limit)
    require(all(isinstance(key, str) and key in choices for key in selected), "选择了不可用的条目")
    require(len(set(selected)) == len(selected), "不得重复选择条目")
    return selected


def flag(value):
    require(type(value) is bool, "声明或表决必须为布尔值")
    return value


def mentions_bot(text, name):
    return bool(re.search(rf"@{re.escape(name)}(?=$|[\s,，.。:：;；!?！？@])", text, re.IGNORECASE))


def utc(timestamp):
    return datetime.fromtimestamp(timestamp, timezone.utc).isoformat(timespec="milliseconds") if timestamp is not None else None


class FixedOptionBallot:
    """Single-choice voting over existing options and a frozen roster."""

    @staticmethod
    def create(issue_id, options, voters, deadline):
        require(len(voters) > 0 and len(voters) == len(set(voters)), "表决名单无效")
        require(len(options) >= 2 and len({row["id"] for row in options}) == len(options), "固定选项无效")
        return {"id": uuid4().hex, "issue_id": issue_id, "options": options, "voters": voters[:],
                "ballots": {}, "counts": {}, "threshold": len(voters) // 2 + 1, "status": "open",
                "winner_id": None, "deadline": deadline}

    @staticmethod
    def cast(vote, actor, option_id, clock):
        require(actor in vote["voters"], "当前成员无投票权", 403)
        require(option_id is None or any(option["id"] == option_id for option in vote["options"]), "请选择已冻结的选项")
        if actor in vote["ballots"]:
            require(vote["ballots"][actor] == option_id, "选票已经提交", 409)
            return False
        require(vote["status"] == "open" and vote["deadline"] > clock, "本轮投票已截止", 409)
        vote["ballots"][actor] = option_id
        return True

    @staticmethod
    def close(vote):
        counts = {option["id"]: 0 for option in vote["options"]}
        for option_id in vote["ballots"].values():
            if option_id is not None:
                counts[option_id] += 1
        winner = next((key for key, count in counts.items() if count >= vote["threshold"]), None)
        vote.update(counts=counts, winner_id=winner, status="decided" if winner else "unresolved")


class VotingSession:
    def __init__(self, data):
        self.d = data

    @classmethod
    def create(cls, group_id, topic, bots, seconds, now, discussion=None, *, protocol=2):
        require(len(bots) == PARTICIPANT_COUNT and len({bot["id"] for bot in bots}) == PARTICIPANT_COUNT,
                "投票必须由四名不同 Bot 参与")
        session = cls({
            "id": uuid4().hex, "group_id": group_id, "topic": topic, "participants": bots,
            "phase_seconds": seconds, "created_at": utc(now), "token": 0, "status": "running",
            "submissions": {}, "items": {}, "rounds": {}, "challenges": [], "replies": [],
            "campaigns": [], "reports": [], "exits": [], "rejections": [], "result": None,
            "discussion": discussion or [], "revision": 1,
        })
        if protocol == 2:
            session.d.update(protocol=2, drafts={}, valid_drafts={}, quality_flags=[], revisions=[])
        session.move("draft" if protocol == 2 else "submission", now)
        return session

    @property
    def versioned(self):
        return self.d.get("protocol") == 2

    @property
    def phase(self):
        return self.d["phase"]

    @property
    def participants(self):
        return [bot["id"] for bot in self.d["participants"]]

    @property
    def panel(self):
        return next((report for report in self.d["reports"]
                     if report["status"] in {"pending", "awaiting_human"}), None)

    def move(self, phase, now, mode="collect"):
        self.d.update(phase=phase, mode=mode, token=self.d["token"] + 1,
                      deadline=now + self.d["phase_seconds"], inputs={}, failures={}, working={}, received={})
        if self.versioned and phase.startswith("ballot"):
            self.bind_ballot_items(self.d["rounds"][phase[-1]])

    def bind_ballot_items(self, round_data):
        active = [item for item in self.d["items"].values() if item["state"] == "active"]
        round_data.setdefault("item_versions", {item["id"]: item["version"] for item in active})
        round_data.setdefault("item_texts", {item["id"]: item["text"] for item in active})

    def actors(self):
        if self.d["status"] != "running":
            return []
        if self.d["mode"] == "report_votes":
            return [actor for actor in self.participants if actor != self.panel["accused_id"]]
        if self.phase == "quality_review":
            return self.participants[:1] if self.d["items"] else []
        if self.phase == "quality_correction":
            return [actor for actor in self.participants if self.quality_targets(actor)]
        if self.phase == "revision":
            return [actor for actor in self.participants if self.revision_targets(actor)]
        if self.phase.startswith("ballot"):
            if not any(item["state"] == "active" for item in self.d["items"].values()):
                return []
            declared = self.d["rounds"][self.phase[-1]]["declarations"]
            return [actor for actor in self.participants if declared.get(actor) is True]
        if self.phase == "reply":
            authors = {self.d["items"][challenge["item_id"]]["author_id"] for challenge in self.d["challenges"]}
            return [actor for actor in self.participants if actor in authors]
        if self.phase == "campaign":
            return [actor for actor in self.participants if self.campaign_choices(actor)]
        if self.phase.endswith("_review"):
            previous = {report["reporter_id"] for report in self.d["reports"]}
            return [actor for actor in self.participants if actor not in previous and self.report_sources(actor)]
        return self.participants

    def candidates(self, actor):
        own, other = [], []
        for item in self.d["items"].values():
            if item["state"] == "active":
                (own if item["author_id"] == actor else other).append(item["id"])
        return own, other

    def external_slots(self, round_data, others):
        declared_voters = sum(value is True for value in round_data["declarations"].values())
        return min(len(others), max(0, declared_voters - 1))

    def campaign_choices(self, actor):
        own, _ = self.candidates(actor)
        counts = self.d["rounds"]["1"]["counts"]
        return [item_id for item_id in own if not (self.current_first(item_id) and counts.get(item_id, {}).get("common_priority"))]

    def current_first(self, item_id):
        return self.d["items"][item_id].get("version", 1) == self.d["rounds"]["1"].get("item_versions", {}).get(item_id, 1)

    def quality_targets(self, actor):
        return {row["item_id"] for row in self.d["quality_flags"]
                if self.d["items"][row["item_id"]]["author_id"] == actor}

    def quality_order(self):
        return sorted(self.d["items"], key=lambda key: self.d["submissions"][self.d["items"][key]["author_id"]]["at"])

    def revision_targets(self, actor):
        return {row["item_id"] for row in self.d["replies"] if row["author_id"] == actor
                and row.get("disposition") == "clarify" and self.d["items"][row["item_id"]]["state"] == "active"}

    def report_sources(self, actor):
        phase = self.phase.removesuffix("_review")
        names = {"challenge": "challenges", "reply": "replies", "campaign": "campaigns"}
        if self.versioned and phase == "campaign":
            sources = [{**row, "source_phase": name} for name, key in names.items() for row in self.d[key]]
        else:
            sources = self.d[names[phase]]
        return {entry["id"]: entry for entry in sources if entry["author_id"] != actor and not entry.get("unanswered")}

    @staticmethod
    def conclusion(value, label):
        require(isinstance(value, str) and value.strip() and not re.search(r"[\x00\ud800-\udfff]", value),
                f"{label}缺少有效正文")
        value = value.strip()
        extra = len(value) - VERSIONED_CONCLUSION_LENGTH
        require(extra <= 0, f"{label}超出 {extra} 字（上限 {VERSIONED_CONCLUSION_LENGTH} 字）")
        return value

    def draft_slots(self, value):
        slots = entries(value, 5)
        clean, errors = [], []
        for index, row in enumerate(slots, 1):
            try:
                clean.append(None if row is None or (isinstance(row, str) and not row.strip()) else
                             self.conclusion(row, f"第 {index} 条"))
            except VoteError as error:
                errors.append(str(error))
        require(not errors, "；".join(errors))
        written = [text.casefold() for text in clean if text]
        require(len(written) == len(set(written)), "条目正文重复，请合并或区分")
        return clean + [None] * (5 - len(clean))

    def reply_targets(self, actor):
        return {entry["item_id"] for entry in self.d["challenges"]
                if self.d["items"][entry["item_id"]]["author_id"] == actor}

    def validate(self, actor, value):
        phase = self.phase
        if self.d["mode"] == "report_votes":
            fields(value, ("agree",))
            return {"agree": flag(value["agree"])}
        if phase == "draft":
            require(isinstance(value, dict) and "slots" in value, "缺少 slots 草稿槽位")
            require("confirm" in value, "缺少 confirm 确认字段")
            fields(value, ("slots", "confirm"))
            return {"slots": self.draft_slots(value["slots"]), "confirm": flag(value["confirm"])}
        if phase == "quality_review":
            fields(value, ("flags",))
            flags = []
            ordered = self.quality_order()
            for row in entries(value["flags"], len(ordered)):
                fields(row, ("item_id", "kind", "reason"), ("other_id",))
                item_id = unique_choices([row["item_id"]], ordered, 1)[0]
                kind, other = row["kind"], row.get("other_id")
                require(kind in ("duplicate", "off_topic"), "投前审核只检查语义重复和明显跑题")
                if kind == "duplicate":
                    require(isinstance(other, str) and other in ordered[:ordered.index(item_id)],
                            "重复应标记后提交的条目，并引用较早条目")
                else:
                    require(other is None, "跑题无需引用其他条目")
                flags.append({"item_id": item_id, "kind": kind, "reason": words(row["reason"], 100), "other_id": other})
            unique_choices([row["item_id"] for row in flags], ordered, len(ordered))
            return {"flags": flags}
        if phase in ("revision", "quality_correction"):
            fields(value, ("edits", "confirm"))
            targets = self.revision_targets(actor) if phase == "revision" else self.quality_targets(actor)
            edits = []
            seen = set()
            proposed = {item["id"]: item["text"] for item in self.d["items"].values()
                        if item["author_id"] == actor and item["state"] in {"active", "locked"}}
            for row in entries(value["edits"], len(targets)):
                fields(row, ("item_id", "text"))
                item_id = unique_choices([row["item_id"]], targets, 1)[0]
                require(item_id not in seen, "不得重复修订同一条目")
                seen.add(item_id)
                text = None if phase == "quality_correction" and row["text"] is None else self.conclusion(row["text"], item_id)
                proposed[item_id] = text
                if text != self.d["items"][item_id]["text"]:
                    edits.append({"item_id": item_id, "text": text})
            written = [text.casefold() for text in proposed.values() if text]
            require(len(written) == len(set(written)), "条目正文重复，请区分后再确认")
            return {"edits": edits, "confirm": flag(value["confirm"])}
        if phase == "submission":
            fields(value, ("slots",))
            slots = entries(value["slots"], 5)
            conclusions = [None if slot is None or (isinstance(slot, str) and not slot.strip())
                           else words(slot, MAX_CONCLUSION_LENGTH) for slot in slots]
            return {"slots": conclusions + [None] * (5 - len(slots))}
        if phase.startswith("abstention"):
            fields(value, ("participate",))
            return {"participate": flag(value["participate"])}
        if phase.startswith("ballot"):
            fields(value, ("self_vote", "external_votes"))
            own, others = self.candidates(actor)
            selected = value["self_vote"]
            require(selected in own if own else selected is None, "自投必须选择一条本人有效条目，或在无可选项时为空")
            slots = self.external_slots(self.d["rounds"][phase[-1]], others)
            external = unique_choices(value["external_votes"], others, slots)
            require(len(external) == slots, "外部票须用完可用票位")
            return {"self_vote": selected, "external_votes": external}
        if phase == "challenge":
            fields(value, ("challenges",))
            valid = []
            for row in entries(value["challenges"], MAX_CHALLENGES):
                fields(row, ("item_id", "point", "basis"))
                item_id = unique_choices([row["item_id"]], self.d["items"], 1)[0]
                item = self.d["items"][item_id]
                require(item["author_id"] != actor and item["state"] in {"active", "locked"}, "不能质疑该条目")
                record = {"item_id": item_id, "point": words(row["point"], 30), "basis": words(row["basis"], 30)}
                if self.versioned:
                    record["item_version"] = item["version"]
                valid.append(record)
            return {"challenges": valid}
        if phase == "reply":
            fields(value, ("replies",))
            targets = self.reply_targets(actor)
            valid = []
            for row in entries(value["replies"], len(targets)):
                fields(row, ("item_id", "first", "second", "disposition") if self.versioned else ("item_id", "first", "second"))
                item_id = unique_choices([row["item_id"]], targets, 1)[0]
                first, second = words(row["first"], 30), words(row["second"], 30)
                for segment in (first, second):
                    sentences = re.split(r"[。！？!?…\r\n]+|(?<![0-9])\.|\.(?![0-9])", segment)
                    require(sum(bool(part.strip()) for part in sentences) <= 1, "回复每个字段最多一句")
                record = {"item_id": item_id, "first": first, "second": second}
                if self.versioned:
                    require(row["disposition"] in ("clarify", "decline"), "回复须选择澄清或不采纳")
                    record.update(disposition=row["disposition"], item_version=self.d["items"][item_id]["version"])
                valid.append(record)
            unique_choices([row["item_id"] for row in valid], targets, len(targets))
            return {"replies": valid}
        if phase == "campaign":
            fields(value, ("campaign",))
            row = value["campaign"]
            if row is not None:
                fields(row, ("item_id", "first", "second"))
                item_id = unique_choices([row["item_id"]], self.campaign_choices(actor), 1)[0]
                row = {"item_id": item_id, "first": words(row["first"], 30), "second": words(row["second"], 30)}
            return {"campaign": row}
        fields(value, ("report",))
        report = value["report"]
        if report is None:
            return {"report": None}
        fields(report, ("source_id", "clause"))
        source_id = unique_choices([report["source_id"]], self.report_sources(actor), 1)[0]
        source_phase = self.report_sources(actor)[source_id].get("source_phase", phase.removesuffix("_review"))
        clause = unique_choices([report["clause"]], CLAUSES[source_phase], 1)[0]
        return {"report": {"source_id": source_id, "clause": clause}}

    def record(self, actor, value, now):
        require(actor in self.actors() and actor not in self.d["inputs"] and now < self.d["deadline"],
                "当前阶段已结束或已提交", 409)
        if self.phase in EDITABLE_PHASES:
            # Keep the author's latest attempt for correction, alongside the last valid draft.
            try:
                raw = json.dumps(value, ensure_ascii=False, allow_nan=False).encode("utf-8")
            except ValueError as error:
                raise VoteError("草稿包含无效字符") from error
            require(len(raw) <= 24000, "草稿提交内容过大")
            self.d.setdefault("drafts", {})[actor] = value
        accepted = self.validate(actor, value)
        if self.phase == "draft":
            self.d["valid_drafts"][actor] = {**accepted, "at": utc(now)}
        if self.phase not in EDITABLE_PHASES or accepted["confirm"]:
            self.d["inputs"][actor] = accepted
            self.d.setdefault("received", {})[actor] = utc(now)
        else:
            self.d["failures"].pop(actor, None)
        self.d.setdefault("working", {}).pop(actor, None)

    def can_retry(self, actor):
        limit = 1 if self.phase == "quality_review" else 2
        return self.phase in EDITABLE_PHASES or self.d["failures"].get(actor, 0) < limit

    def fail(self, actor, reason, now):
        self.d.setdefault("working", {}).pop(actor, None)
        self.d["failures"][actor] = self.d["failures"].get(actor, 0) + 1
        self.d["rejections"].append({"phase": self.phase, "mode": self.d["mode"], "actor_id": actor,
                                     "reason": reason, "at": utc(now)})

    def advance(self, now):
        changed = False
        while self.d["status"] == "running":
            actors = self.actors()
            outstanding = [actor for actor in actors if actor not in self.d["inputs"]
                           and self.can_retry(actor)]
            if outstanding and now < self.d["deadline"]:
                break
            for actor in outstanding:
                reason = "阶段超时，未收到有效提交"
                if self.phase == "draft" and actor in self.d["valid_drafts"]:
                    reason = "阶段超时，采用最后有效草稿"
                elif self.phase in ("quality_correction", "revision"):
                    reason = "阶段超时，保留已定稿的结论"
                self.d["rejections"].append({"phase": self.phase, "mode": self.d["mode"], "actor_id": actor,
                                             "reason": reason, "at": utc(now)})
            self.close_stage(now)
            changed = True
        return changed

    def stop(self, now):
        """Keep the accepted portion of the current stage without closing or tallying it."""
        if self.d["status"] == "stopped":
            return False
        require(self.d["status"] != "complete", "投票已完成，不能停止", 409)
        # Keep the token so provisional entry IDs remain stable. The terminal
        # status rejects late workers and prevents any new claims or decisions.
        self.d.update(stopped_stage={**self.stage(), "pending": []}, stopped_at=utc(now),
                      status="stopped", deadline=None, working={})
        return True

    def close_stage(self, now):
        actions = self.d["inputs"]
        phase = self.phase
        if self.d["mode"] == "report_votes":
            report = self.panel
            report["votes"] = {actor: actions.get(actor, {}).get("agree") for actor in self.actors()}
            report["resolved_at"] = utc(now)
            if all(vote is True for vote in report["votes"].values()) and len(report["votes"]) == 3:
                report["status"] = "awaiting_human"
                self.d.update(status="awaiting_human", deadline=None, token=self.d["token"] + 1)
            else:
                report["status"] = "dismissed"
                self.next_report_or_phase(now)
            return
        if phase.startswith("ballot"):
            self.count_round(phase[-1], actions)
        elif phase == "draft":
            self.freeze_drafts(actions, now)
        elif phase == "quality_review":
            self.d["quality_flags"] = next(iter(actions.values()), {}).get("flags", [])
        elif phase in ("quality_correction", "revision"):
            self.commit_edits(actions, now)
        else:
            self.d.update(self.stage_content(closing=True))
        if phase.endswith("_review"):
            self.next_report_or_phase(now)
        else:
            self.next_phase(now)

    def freeze_drafts(self, confirmed, now):
        valid = self.d.pop("valid_drafts")
        for actor in self.participants:
            draft = valid.get(actor)
            slots = [None] * 5
            for index, text in enumerate(draft["slots"] if draft else []):
                if text:
                    key = uuid5(NAMESPACE_URL, f"vote/{self.d['id']}/draft/{actor}/{index}").hex
                    self.d["items"][key] = {"id": key, "author_id": actor, "text": text, "slot": index + 1,
                                             "state": "active", "version": 1}
                    slots[index] = key
            status = ("submitted" if actor in confirmed else "auto_confirmed") if any(slots) else "missing"
            submitted_at = draft["at"] if actor in confirmed else utc(now)
            self.d["submissions"][actor] = {"slots": slots, "status": status, "at": submitted_at if any(slots) else None}
        self.d.pop("drafts", None)

    def commit_edits(self, actions, now):
        for actor, submission in actions.items():
            for edit in submission["edits"]:
                item = self.d["items"][edit["item_id"]]
                new = edit["text"]
                if self.phase == "quality_correction":
                    if new is None:
                        self.d["submissions"][actor]["slots"][item["slot"] - 1] = None
                        del self.d["items"][item["id"]]
                    else:
                        item["text"] = new
                    continue
                before = item["text"]
                diff = [{"op": op, "before": before[a:b], "after": new[c:d]}
                        for op, a, b, c, d in SequenceMatcher(None, before, new, autojunk=False).get_opcodes()
                        if op != "equal"]
                reply = next(row for row in self.d["replies"] if row["item_id"] == item["id"])
                self.d["revisions"].append({"item_id": item["id"], "author_id": actor, "reply_id": reply["id"],
                                            "from_version": item["version"], "to_version": item["version"] + 1,
                                            "before": before, "after": new, "diff": diff, "at": utc(now)})
                item.update(text=new, version=item["version"] + 1)

    def stage_content(self, *, closing=False):
        """Project accepted entries without advancing the protocol or changing a participant's prompt."""
        actions = self.d["inputs"]
        received = self.d.get("received", {})
        phase = self.phase
        actors = [a for a in self.participants if closing or a in actions]

        def entry_id(actor, slot=0):
            # Re-reading a preview and closing its stage must refer to the very same entry.
            return uuid5(NAMESPACE_URL, f"vote/{self.d['id']}/{self.d['token']}/{actor}/{slot}").hex

        def entry(actor, index, row):
            return {"id": entry_id(actor, index), "author_id": actor, "submitted_at": received.get(actor), **row}

        if self.d["mode"] == "report_votes":
            votes = {actor: row["agree"] for actor, row in actions.items()}
            return {"reports": [{**report, "votes": votes} if report is self.panel else report
                                for report in self.d["reports"]]}
        if phase == "submission":
            items, submissions = {}, {}
            for actor in actors:
                action = actions.get(actor)
                slots = [None] * 5
                for index, text in enumerate(action["slots"] if action else []):
                    if text:
                        key = entry_id(actor, index)
                        items[key] = {"id": key, "author_id": actor, "text": text, "slot": index + 1, "state": "active"}
                        slots[index] = key
                submissions[actor] = {"slots": slots, "status": "submitted" if action else "missing"}
            return {"items": items, "submissions": submissions}
        if phase.startswith("abstention"):
            declarations = {actor: actions.get(actor, {}).get("participate") for actor in actors}
            return {"rounds": {**self.d["rounds"], phase[-1]: {"declarations": declarations}}}
        if phase.startswith("ballot"):
            number = phase[-1]
            counts = self.tally(actions)
            current = {**self.d["rounds"][number], "submitted_ballots": dict(actions), "provisional_counts": counts}
            return {"rounds": {**self.d["rounds"], number: current}}
        if phase == "challenge":
            return {"challenges": [entry(actor, i, row) for actor in actors
                                   for i, row in enumerate(actions.get(actor, {}).get("challenges", []))]}
        if phase == "reply":
            rows = []
            for actor in actors:
                replies = {row["item_id"]: row for row in actions.get(actor, {}).get("replies", [])}
                for i, item_id in enumerate(sorted(self.reply_targets(actor))):
                    row = replies.get(item_id, {"item_id": item_id, "unanswered": True})
                    if self.versioned and row.get("unanswered"):
                        row = {**row, "disposition": "unclarified", "item_version": self.d["items"][item_id]["version"]}
                    rows.append(entry(actor, i, row))
            return {"replies": rows}
        if phase == "campaign":
            return {"campaigns": [entry(actor, 0, row) for actor in actors
                                  if (row := actions.get(actor, {}).get("campaign"))
                                  and row["item_id"] in self.campaign_choices(actor)]}
        reports = list(self.d["reports"])
        for actor in actors:
            choice = actions.get(actor, {}).get("report")
            if choice:
                source = self.report_sources(actor)[choice["source_id"]]
                source_phase = source.get("source_phase", phase.removesuffix("_review"))
                reports.append({
                    "id": entry_id(actor), "reporter_id": actor, "accused_id": source["author_id"],
                    "phase": source_phase, "clause": choice["clause"],
                    "clause_text": CLAUSES[source_phase][choice["clause"]],
                    "original": source, "status": "pending", "filed_at": received.get(actor),
                })
        return {"reports": reports}

    def next_phase(self, now):
        phases = VERSIONED_PHASES if self.versioned else PHASES
        if self.phase in EDITABLE_PHASES:
            self.d.pop("drafts", None)
        phase = phases[phases.index(self.phase) + 1]
        self.move(phase, now)
        if phase == "complete":
            self.d.update(status="complete", deadline=None, completed_at=utc(now), result=self.final_result())

    def next_report_or_phase(self, now):
        if self.panel:
            self.move(self.phase, now, "report_votes")
        else:
            self.next_phase(now)

    def decide(self, report_id, violation, reason, now):
        report = self.panel
        require(self.d["status"] == "awaiting_human" and report and report["id"] == report_id,
                "该举报当前不能裁定", 409)
        report.update(status="violation" if violation else "cleared",
                      decision={"violation": violation, "reason": reason, "at": utc(now)})
        if violation:
            for item in self.d["items"].values():
                if item["author_id"] == report["accused_id"] and item["state"] == "active":
                    item["state"] = "removed"
                    self.d.setdefault("exits", []).append({"item_id": item["id"], "author_id": item["author_id"],
                                                           "report_id": report_id, "at": report["decision"]["at"]})
        self.d["status"] = "running"
        self.next_report_or_phase(now)
        self.advance(now)

    def tally(self, ballots):
        """The live tally is untrimmed. Only count_round may award or lock a result."""
        stats = {}
        for item_id, item in self.d["items"].items():
            if item["state"] != "active":
                continue
            self_vote = ballots.get(item["author_id"], {}).get("self_vote") == item_id
            external = sum(item_id in ballot["external_votes"] for ballot in ballots.values())
            stats[item_id] = {"self": self_vote, "external": external, "total": int(self_vote) + external}
        return stats

    def count_round(self, number, ballots):
        round_data = self.d["rounds"][number]
        v = len(ballots)
        external_limit = max(0, v - 1)
        effective_ballots = {actor: {"self_vote": ballot["self_vote"],
                                     "external_votes": ballot["external_votes"][:external_limit]}
                             for actor, ballot in ballots.items()}
        stats = self.tally(effective_ballots)
        if self.versioned:
            self.bind_ballot_items(round_data)
        for item_id, row in stats.items():
            consensus = v >= 3 and row["self"] and row["external"] == v - 1
            common = not consensus and row["total"] == v - 1 and row["external"] >= 1
            row.update(consensus=consensus, common_priority=common, v=v, round=int(number))
            if consensus:
                self.d["items"][item_id].update(state="locked", locked_round=int(number))
        abstentions = {}
        for actor, declared in round_data["declarations"].items():
            if actor not in ballots:
                abstentions[actor] = "declared" if declared is False else "no_ballot" if declared is True else "no_declaration"
        round_data.update(ballots=effective_ballots, actual_voter_count=v, counts=stats, abstentions=abstentions)
        if effective_ballots != ballots:
            round_data["submitted_ballots"] = ballots

    def final_result(self, seed=None):
        rounds = self.d["rounds"]
        first, second = (rounds[number]["counts"] for number in ("1", "2"))
        locked = sorted((item for item in self.d["items"].values() if item["state"] == "locked"),
                        key=lambda item: item["locked_round"])
        consensus = [item["id"] for item in locked[:MAX_RESULT_ITEMS]]
        common, pool = [], []

        def first_external(item_id):
            return first.get(item_id, {}).get("external", 0) if self.current_first(item_id) else 0

        for item_id, item in self.d["items"].items():
            if item["state"] != "active":
                continue
            if ((self.current_first(item_id) and first.get(item_id, {}).get("common_priority"))
                    or second.get(item_id, {}).get("common_priority")):
                common.append(item_id)
            elif item_id in second:
                pool.append(item_id)

        common = common[:MAX_RESULT_ITEMS - len(consensus)]
        seed = seed or secrets.token_hex(8)
        pool.sort()
        random.Random(int(seed, 16)).shuffle(pool)
        pool.sort(key=lambda item_id: (-second[item_id]["external"], -first_external(item_id)))

        eligible = [item_id for item_id in pool if second[item_id]["total"] >= 2]
        fallback = eligible[:MAX_RESULT_ITEMS - len(consensus) - len(common)]
        ranking = [{"item_id": item_id, "round_2_external": second[item_id]["external"],
                    "round_1_external": first_external(item_id),
                    "round_2_total": second[item_id]["total"],
                    "eligible": second[item_id]["total"] >= 2, "selected": item_id in fallback}
                   for item_id in pool]
        labels = (dict.fromkeys(consensus, "consensus") | dict.fromkeys(common, "common_priority")
                  | dict.fromkeys(fallback, "fallback"))
        items = [{"item_id": item_id, "state": item["state"], "label": labels.get(item_id),
                  "rounds": {"1": first.get(item_id), "2": second.get(item_id)}}
                 for item_id, item in self.d["items"].items()]
        return {"consensus": consensus, "common_priority": common, "fallback": fallback,
                "items": items, "fallback_ranking": ranking, "random_seed": seed}

    def public_result(self):
        result = self.d.get("result")
        if not isinstance(result, dict):
            return None
        return self.final_result(seed=result.get("random_seed") or self.d["id"])

    @staticmethod
    def public_round(round_data):
        keys = ("declarations", "actual_voter_count", "counts", "abstentions", "item_versions", "item_texts")
        return {key: round_data[key] for key in keys if key in round_data}

    def stage(self):
        """Shared participation metadata, independent of any actor's answers."""
        status = self.d["status"]
        if status == "stopped":
            return self.d["stopped_stage"]
        mode = self.d["mode"]
        if self.phase in PRIVATE_PHASES:
            return {"phase": self.phase, "mode": mode, "actors": [], "completed": [],
                    "pending": [], "failures": {}, "report_id": None}
        if status == "running":
            actors = self.actors()
        elif status == "awaiting_human" and self.panel:
            actors = [actor for actor in self.participants if actor != self.panel["accused_id"]]
        else:
            actors = []
        inputs = self.d["inputs"]
        failures = {actor: count for actor, count in self.d["failures"].items()
                    if actor in actors and count}
        if status == "awaiting_human" and self.panel:
            votes = self.panel.get("votes", {})
            completed = [actor for actor in actors
                         if actor in inputs or votes.get(actor) is not None]
        else:
            completed = [actor for actor in actors if actor in inputs]
        pending = [actor for actor in actors
                   if actor not in completed and self.can_retry(actor)]
        return {"phase": self.phase, "mode": mode, "actors": actors,
                "completed": completed, "pending": pending, "failures": failures,
                "report_id": self.panel["id"] if self.panel and (
                    mode == "report_votes" or status == "awaiting_human") else None}

    def summary(self):
        stage = self.stage()
        keys = ("id", "group_id", "topic", "phase", "mode", "status", "created_at",
                "source_message_id", "initiator_bot_id", "revision", "stopped_at", "protocol")
        data = {key: self.d[key] for key in keys if key in self.d}
        count = len(self.d["items"])
        if self.phase in PRIVATE_PHASES:
            count = 0
        if self.phase == "submission":
            count = sum(bool(slot) for row in self.d["inputs"].values() for slot in row["slots"])
        data.update(participants=[{key: bot[key] for key in ("id", "name", "model_id")}
                                  for bot in self.d["participants"]],
                    submitted_item_count=count, deadline=utc(self.d["deadline"]), stage=stage,
                    progress={"expected": len(stage["actors"]), "submitted": len(stage["completed"])},
                    pending_report_id=self.panel["id"] if self.d["status"] == "awaiting_human" else None)
        return data

    def model_view(self):
        """Group chat context is limited to settled contributions and aggregate ballot results."""
        data = self.summary()
        for key in ("submissions", "challenges", "replies", "campaigns", "reports", "completed_at", "phase_seconds", "revisions"):
            if key in self.d:
                data[key] = self.d[key]
        published = [] if self.phase in PRIVATE_PHASES else list(self.d["items"].values())
        if self.phase in PRIVATE_PHASES:
            data["submissions"] = {}
        data.update(items=published, submitted_item_count=len(published),
                    rounds={number: self.public_round(row) for number, row in self.d["rounds"].items()},
                    result=self.public_result(), exits=self.d.get("exits", []))
        return data

    def public(self):
        """Operator-only snapshot. Keep both the in-flight view and individual votes out of prompts."""
        data = self.model_view()
        data["rounds"] = dict(self.d["rounds"])
        if self.d["status"] in ("running", "stopped") and self.phase not in PRIVATE_PHASES | {"revision"}:
            preview = self.stage_content()
            if "items" in preview:
                preview["items"] = list(preview["items"].values())
                preview["submitted_item_count"] = len(preview["items"])
            data.update(preview)
        if self.d["status"] == "stopped":
            data["reports"] = [
                {**report, "status": "stopped"} if report["status"] in ("pending", "awaiting_human") else report
                for report in data["reports"]
            ]
        data["rejections"] = [row for row in self.d["rejections"] if row["phase"] not in PRIVATE_PHASES | {"revision"}]
        data["activity"] = self.activity(data["stage"])
        return data

    def activity(self, stage):
        rows = {}
        for actor in stage["actors"]:
            failures = stage["failures"].get(actor, 0)
            started = self.d.get("working", {}).get(actor)
            if actor in stage["completed"]:
                state = "completed"
            elif not self.can_retry(actor):
                state = "failed"
            elif self.d["status"] == "stopped":
                state = "stopped"
            elif started:
                state = "retrying" if failures else "running"
            else:
                state = "queued"
            row = {"state": state, "attempt": failures + int(state in {"running", "retrying", "completed"})}
            if started:
                row["started_at"] = started
            if actor in self.d.get("received", {}):
                row["submitted_at"] = self.d["received"][actor]
            if failures:
                row["reason"] = next((r["reason"] for r in reversed(self.d["rejections"])
                                      if r["actor_id"] == actor), "")
            rows[actor] = row
        return rows

    def prompt(self, actor):
        discussion = self.d.get("discussion", [])
        earlier = []
        for message in discussion[:-2]:
            text = context_excerpt(message["text"], 180)
            earlier.append({**message, "text": text, "excerpt": True} if text != message["text"] else message)
        context = {"topic": self.d["topic"], "group_id": self.d["group_id"], "actor_id": actor, "phase": self.phase,
                   "discussion": earlier + discussion[-2:]}
        profile = next((bot.get("instructions") for bot in self.d["participants"] if bot["id"] == actor), "")
        if profile:
            context["role_context"] = profile
        own, others = self.candidates(actor)
        if self.phase not in {"submission", "draft", "quality_correction"}:
            context["items"] = list(self.d["items"].values())
        if self.phase in EDITABLE_PHASES and actor in self.d.get("drafts", {}):
            context["your_draft"] = self.d["drafts"][actor]
        if self.phase == "draft":
            context["your_last_valid_draft"] = self.d["valid_drafts"].get(actor, {}).get("slots")
            instruction = ('独立起草 JSON {"slots":["结论",null],"confirm":false}。可增删改和留空，默认仅写 2–3 条，每条最多 100 字。'
                           '初次先用 confirm:false 保存草稿。收到你自己的草稿后复核并修正；满意时以 confirm:true 最终确认。'
                           '退回后按提示修正，仍可确认。其他参与者的草稿与进度均不可见。')
        elif self.phase == "quality_review":
            context["items"] = [self.d["items"][key] for key in self.quality_order()]
            instruction = ('投前只检查实质重复和明显跑题，禁止评价方案优劣。items 的顺序是提交顺序。'
                           '输出 {"flags":[{"item_id":"后交条目ID","kind":"duplicate","other_id":"先交条目ID","reason":"原因"}]}。'
                           '跑题用 off_topic，可省略 other_id；无问题用空数组。')
        elif self.phase == "quality_correction":
            targets = self.quality_targets(actor)
            context["your_flagged_items"] = [self.d["items"][key] for key in sorted(targets)]
            context["feedback"] = [row for row in self.d["quality_flags"] if row["item_id"] in targets]
            instruction = ('请区分重复内容、纠正明显跑题或撤回被标记的本人条目。输出 '
                           '{"edits":[{"item_id":"本人条目ID","text":"修正正文或用 null 撤回"}],"confirm":true}。'
                           'confirm:false 保存改稿，空数组表示维持原稿。文本最多 100 字。')
        elif self.phase == "revision":
            targets = self.revision_targets(actor)
            context["revision_options"] = sorted(targets)
            context["challenges"] = [row for row in self.d["challenges"] if row["item_id"] in targets]
            context["your_clarifications"] = [row for row in self.d["replies"] if row["item_id"] in targets]
            instruction = ('只修改清单中由你澄清的本人条目。把回复里的验收条件、阈值或适用范围写回正文，'
                           '保留核心立场。输出 {"edits":[{"item_id":"本人条目ID","text":"修订正文"}],"confirm":true}。'
                           '正文最多 100 字。可用 confirm:false 保存改稿；不改交空数组；未确认维持原版。')
        elif self.phase == "submission":
            instruction = ('输出 JSON 的 slots 数组。先独立判断，默认只提交最关键的 2–3 条结论；有其他独立且影响决定的事项时才增加。'
                           f'最多五条，每条最多 {MAX_CONCLUSION_LENGTH} 字。空槽可以省略或填 JSON null，无需凑满。')
        elif self.phase.startswith("abstention"):
            instruction = '输出 {"participate":true} 表示参与，或 {"participate":false} 表示整轮弃权。声明公开并锁定。'
        elif self.phase.startswith("ballot"):
            round_data = self.d["rounds"][self.phase[-1]]
            context.update(self_options=own, external_options=others, external_slots=self.external_slots(round_data, others),
                           declarations=round_data["declarations"])
            instruction = ('返回 JSON 字段 self_vote 和 external_votes。self_vote 有本人选项时填本人条目 ID，否则填 null。'
                           'external_votes 是条目 ID 数组，填满给定票位且条目各异，按支持优先顺序填写。'
                           '有人未交有效选票时，按实际人数只计前面的外部票。独立做决定。')
            if self.phase == "ballot_2":
                context.update(first_round=self.public_round(self.d["rounds"]["1"]), challenges=self.d["challenges"],
                               replies=self.d["replies"], campaigns=self.d["campaigns"])
                if self.versioned:
                    context["revisions"] = self.d["revisions"]
                    instruction += '次轮选择当前终稿，首轮票只供历史参考，不能继承。回复标记 unclarified 的条目仍可投票。'
        elif self.phase == "challenge":
            context["challenge_limit"] = MAX_CHALLENGES
            instruction = ('输出 {"challenges":[{"item_id":"条目ID","point":"质疑点","basis":"依据"}]}。'
                           f'本场每人最多 {MAX_CHALLENGES} 条质疑，可以留空。'
                           '只质疑他人的有效或已锁定条目。质疑点、依据各最多 30 字，依据应引用原文、事实或数据。')
        elif self.phase == "reply":
            context["challenges"] = [row for row in self.d["challenges"] if row["item_id"] in self.reply_targets(actor)]
            instruction = '输出 {"replies":[{"item_id":"条目ID","first":"第一句","second":"第二句"}]}。每个被质疑的本人条目最多一份合并回复，每句最多30字。允许省略；只回应质疑。'
            if self.versioned:
                instruction += '每份提供 disposition 为 clarify（澄清）或 decline（不采纳并解释原因）。省略则记录为未澄清。'
        elif self.phase == "campaign":
            first_round = self.d["rounds"]["1"]
            context.update(choices=self.campaign_choices(actor), first_round=self.public_round(first_round),
                           own_first_ballot=first_round.get("ballots", {}).get(actor),
                           challenges=self.d["challenges"], replies=self.d["replies"])
            instruction = ('为本人一项尚未达标的有效条目争取支持；如选择条目，输出 '
                           '{"campaign":{"item_id":"条目ID","first":"说明","second":"说明"}}。'
                           '两个字段各最多30字。可以自愿说明自己的首轮选择，不可贬损其他条目。'
                           '不拉票可用 {"campaign":null}。')
        elif self.d["mode"] == "report_votes":
            context["report"] = self.panel
            context["clauses"] = CLAUSES[self.panel["phase"]]
            instruction = '你独立审阅举报。只判断原文是否越过所列条款，不裁决观点对错。同意输出 {"agree":true}，不同意输出 {"agree":false}。'
        else:
            context["sources"] = list(self.report_sources(actor).values())
            context["clauses"] = CLAUSES if self.versioned else CLAUSES[self.phase.removesuffix("_review")]
            instruction = '检查已公布文本是否有明确语义越界。输出 {"report":{"source_id":"原文ID","clause":"条款编号"}} 或 {"report":null}，一次最多举报一段他人原文。只有越出阶段功能才举报。'
        previous = next((row["reason"] for row in reversed(self.d["rejections"])
                         if row["actor_id"] == actor), "")
        if self.d["failures"].get(actor):
            instruction += '上一次提交未通过：' + f"{previous}。"
        return instruction + "\n" + json.dumps(context, ensure_ascii=False)


class Voting:
    """SQLite-backed session runner. Transitions and acceptance share a write transaction."""

    def __init__(self, workspace):
        self.workspace = workspace
        self.signal = Event()
        self.stopping = Event()
        self.running_jobs = set()
        self.jobs_lock = Lock()
        self.index_revision = uuid4().hex
        self.watch_lock = Lock()
        self.watchers = {}
        with self.workspace.transaction(write=True) as db:
            db.execute("""CREATE TABLE IF NOT EXISTS voting_sessions (
                id TEXT PRIMARY KEY, group_id TEXT NOT NULL, status TEXT NOT NULL, payload TEXT NOT NULL
            )""")
            db.execute("""CREATE UNIQUE INDEX IF NOT EXISTS voting_one_active_per_group
                ON voting_sessions(group_id) WHERE status IN ('running', 'awaiting_human')""")
            db.execute("DROP INDEX IF EXISTS voting_one_open_per_group")
            db.execute("""CREATE TABLE IF NOT EXISTS voting_permissions (
                group_id TEXT NOT NULL, bot_id TEXT NOT NULL, PRIMARY KEY (group_id, bot_id)
            )""")
            db.execute("""CREATE TABLE IF NOT EXISTS voting_permission_requests (
                id TEXT PRIMARY KEY, group_id TEXT NOT NULL, bot_id TEXT NOT NULL, source_message_id TEXT NOT NULL,
                payload TEXT NOT NULL, UNIQUE (group_id, bot_id, source_message_id)
            )""")

    def group_roster(self, db, group_id):
        data = self.workspace.read_workspace(db)
        group = next((row for row in data["groups"] if row["id"] == group_id), None)
        require(group is not None, "找不到群聊", 404)
        return group, {bot["id"]: bot for bot in data["bots"]}

    def participants(self, group, roster, chosen, initiator_id=None):
        configured = {model["id"] for model in self.workspace.models.public() if not model.get("demo")}
        if chosen is None and initiator_id:
            chosen = []
            used = set()
            for member in dict.fromkeys([initiator_id, *group["member_ids"]]):
                model = roster.get(member, {}).get("model_id")
                if model in configured and model not in used:
                    chosen.append(member)
                    used.add(model)
                if len(chosen) == 4:
                    break
        choices = unique_choices(chosen, group["member_ids"], 4)
        require(len(choices) == 4, "群内需要四名使用不同模型的参会 Bot")
        bots = [{key: roster[actor].get(key) for key in ("id", "name", "model_id", "instructions")} for actor in choices]
        models = {bot["model_id"] for bot in bots}
        require(len(models) == 4 and models <= configured, "必须使用四个不同的已配置模型")
        return bots

    def request_source(self, db, group, roster, initiator_id, source_id):
        initiator = roster.get(initiator_id)
        source = self.workspace.get_message(db, source_id)
        require(initiator and initiator_id in group["member_ids"] and source["role"] == "user"
                and source["conversation_id"] == group["id"] and mentions_bot(source["text"], initiator["name"]),
                "当前消息未点名该 Bot 发起群投票", 403)
        return source

    @staticmethod
    def existing_for_source(db, group_id, source_id):
        row = db.execute(
            "SELECT payload FROM voting_sessions WHERE group_id=? AND json_extract(payload, '$.source_message_id')=?",
            (group_id, source_id),
        ).fetchone()
        return VotingSession(json.loads(row[0])).public() if row else None

    @staticmethod
    def require_available(db, group_id):
        require(not db.execute("SELECT 1 FROM voting_sessions WHERE group_id=? AND status IN ('running', 'awaiting_human')",
                               (group_id,)).fetchone(), "本群已有进行中的投票", 409)

    @staticmethod
    def insert_session(db, group_id, topic, bots, seconds, roster, source=None, initiator_id=None):
        history = []
        # For a requested vote, keep the same discussion cutoff even if approval comes much later.
        last_sequence = source["sequence"] if source else 9_223_372_036_854_775_807
        for (payload,) in db.execute(
                "SELECT payload FROM messages WHERE conversation_id=? AND role <> 'system' AND sequence <= ? "
                "ORDER BY sequence DESC LIMIT 12", (group_id, last_sequence)):
            message = json.loads(payload)
            text = str(message.get("text") or "").strip()
            if not text:
                continue
            speaker_id = message.get("bot_id")
            speaker = roster.get(speaker_id, {}).get("name") if speaker_id else "用户"
            if message.get("attachments"):
                text += "\n[附件：" + "、".join(str(item.get("name") or "") for item in message["attachments"]) + "]"
            history.append({"message_id": message.get("id"), "role": message.get("role"),
                            "speaker_id": speaker_id, "speaker": speaker or "成员",
                            "text": text[:1500], "created_at": message.get("created_at")})
        history.reverse()
        session = VotingSession.create(group_id, topic, bots, seconds, time(), discussion=history)
        if source:
            session.d.update(initiator_bot_id=initiator_id, source_message_id=source["id"])
        db.execute("INSERT INTO voting_sessions VALUES (?, ?, ?, ?)",
                   (session.d["id"], group_id, session.d["status"], json.dumps(session.d)))
        return session.public()

    def create(self, group_id, payload, *, initiator_bot_id=None, source_message_id=None):
        bot_initiated = initiator_bot_id is not None
        if bot_initiated:
            fields(payload, ("topic",), ("bot_ids",))
        else:
            fields(payload, ("topic", "bot_ids"), ("phase_seconds",))
        topic = words(payload["topic"], 4000)
        seconds = payload.get("phase_seconds", 120)
        require(type(seconds) is int and 5 <= seconds <= 3600, "阶段时限必须为 5 至 3600 秒")
        with self.workspace.transaction(write=True) as db:
            group, roster = self.group_roster(db, group_id)
            source = None
            if bot_initiated:
                source = self.request_source(db, group, roster, initiator_bot_id, source_message_id)
                existing = self.existing_for_source(db, group_id, source_message_id)
                if existing:
                    return existing
                row = db.execute("SELECT payload FROM voting_permission_requests WHERE group_id=? AND bot_id=? AND source_message_id=?",
                                 (group_id, initiator_bot_id, source_message_id)).fetchone()
                if row:
                    request = json.loads(row[0])
                    require(request["status"] == "pending", "这条消息的投票授权已被拒绝", 403)
                    return {"status": "approval_required", "request_id": request["id"], "topic": request["topic"]}
            bots = self.participants(group, roster, payload.get("bot_ids"), initiator_bot_id)
            self.require_available(db, group_id)
            if bot_initiated and not db.execute("SELECT 1 FROM voting_permissions WHERE group_id=? AND bot_id=?",
                                                (group_id, initiator_bot_id)).fetchone():
                request = {"id": uuid4().hex, "group_id": group_id, "bot_id": initiator_bot_id,
                           "source_message_id": source_message_id, "topic": topic, "status": "pending",
                           "created_at": utc(time()), "bot_ids": [bot["id"] for bot in bots]}
                db.execute("INSERT INTO voting_permission_requests VALUES (?, ?, ?, ?, ?)",
                           (request["id"], group_id, initiator_bot_id, source_message_id, json.dumps(request)))
                session = {"status": "approval_required", "request_id": request["id"], "topic": topic}
            else:
                session = self.insert_session(db, group_id, topic, bots, seconds, roster, source, initiator_bot_id)
        self.index_revision = uuid4().hex
        self.signal.set()
        return session

    def permissions(self, group_id):
        with self.workspace.transaction() as db:
            group, _ = self.group_roster(db, group_id)
            grants = db.execute("SELECT bot_id FROM voting_permissions WHERE group_id=? ORDER BY rowid", (group_id,))
            requests = db.execute("SELECT payload FROM voting_permission_requests WHERE group_id=? ORDER BY rowid DESC",
                                  (group_id,))
            return {"granted_bot_ids": [bot_id for (bot_id,) in grants if bot_id in group["member_ids"]],
                    "requests": [json.loads(payload) for (payload,) in requests]}

    def decide_permission(self, group_id, request_id, payload):
        fields(payload, ("approved",))
        approved = flag(payload["approved"])
        with self.workspace.transaction(write=True) as db:
            group, roster = self.group_roster(db, group_id)
            row = db.execute("SELECT payload FROM voting_permission_requests WHERE id=? AND group_id=?",
                             (request_id, group_id)).fetchone()
            require(row is not None, "找不到当前群的投票授权请求", 404)
            request = json.loads(row[0])
            decided = "approved" if approved else "rejected"
            if request["status"] != "pending":
                require(request["status"] == decided, "授权请求已处理", 409)
                session = self.read(db, request["session_id"]).public() if approved else None
                return {"request": request, "session": session}
            session = None
            if approved:
                actor = request["bot_id"]
                source = self.request_source(db, group, roster, actor, request["source_message_id"])
                session = self.existing_for_source(db, group_id, source["id"])
                if not session:
                    self.require_available(db, group_id)
                    bots = self.participants(group, roster, request["bot_ids"])
                    session = self.insert_session(db, group_id, request["topic"], bots, 120, roster, source, actor)
                db.execute("INSERT OR IGNORE INTO voting_permissions VALUES (?, ?)", (group_id, actor))
                request["session_id"] = session["id"]
            request.update(status=decided, decided_at=utc(time()))
            db.execute("UPDATE voting_permission_requests SET payload=? WHERE id=?", (json.dumps(request), request_id))
        self.index_revision = uuid4().hex
        if session:
            self.signal.set()
        return {"request": request, "session": session}

    def revoke_permission(self, group_id, bot_id):
        with self.workspace.transaction(write=True) as db:
            self.group_roster(db, group_id)
            db.execute("DELETE FROM voting_permissions WHERE group_id=? AND bot_id=?", (group_id, bot_id))
        self.index_revision = uuid4().hex
        return {"group_id": group_id, "bot_id": bot_id, "granted": False}

    @staticmethod
    def read(db, session_id):
        row = db.execute("SELECT payload FROM voting_sessions WHERE id=?", (session_id,)).fetchone()
        require(row is not None, "找不到投票", 404)
        return VotingSession(json.loads(row[0]))

    @staticmethod
    def save(db, session, *, visible=True):
        if visible:
            session.d["revision"] = session.d.get("revision", 0) + 1
        db.execute("UPDATE voting_sessions SET status=?, payload=? WHERE id=?",
                   (session.d["status"], json.dumps(session.d), session.d["id"]))
        if session.d["status"] == "complete":
            group_chapters.seal(db, session.d["group_id"], session.d["topic"][:80],
                                event_key=f"vote:{session.d['id']}")

    def notify(self, session_id, *, index=False):
        """Notify only after commit. A watcher always reads the authoritative version from SQLite."""
        if index:
            self.index_revision = uuid4().hex
        with self.watch_lock:
            for changed in self.watchers.pop(session_id, ()):
                changed.set()

    def get(self, session_id, after=None, *, timeout=10):
        if after is None:
            with self.workspace.transaction() as db:
                return self.read(db, session_id).public()
        # Subscribe before reading to cover a commit between the initial read and the wait.
        # No SQLite transaction or scheduler lock stays open during this wait.
        changed = Event()
        with self.watch_lock:
            self.watchers.setdefault(session_id, set()).add(changed)
        try:
            with self.workspace.transaction() as db:
                session = self.read(db, session_id)
            if session.d.get("revision", 0) == after and session.d["status"] in ("running", "awaiting_human"):
                if not self.stopping.is_set() and not changed.wait(timeout):
                    return {"unchanged": True}
                with self.workspace.transaction() as db:
                    session = self.read(db, session_id)
            return session.public()
        finally:
            with self.watch_lock:
                waiting = self.watchers.get(session_id)
                if waiting is not None:
                    waiting.discard(changed)
                    if not waiting:
                        self.watchers.pop(session_id)

    def export(self, session_id):
        result = self.get(session_id)
        require(result["status"] in ("complete", "stopped"), "投票结束后才能导出完整记录", 409)
        return result

    def list(self, group_id=None):
        with self.workspace.transaction() as db:
            if group_id is None:
                rows = db.execute("SELECT payload FROM voting_sessions WHERE status='awaiting_human' ORDER BY rowid DESC")
            else:
                rows = db.execute("SELECT payload FROM voting_sessions WHERE group_id=? ORDER BY rowid DESC", (group_id,))
            return {"sessions": [VotingSession(json.loads(row[0])).summary() for row in rows]}

    def stop(self, session_id, payload):
        fields(payload, ())
        with self.workspace.transaction(write=True) as db:
            session = self.read(db, session_id)
            changed = session.stop(time())
            if changed:
                self.save(db, session)
        if changed:
            self.notify(session_id, index=True)
            self.signal.set()
        return session.public()

    def decide(self, session_id, report_id, payload):
        fields(payload, ("violation",), ("reason",))
        violation = flag(payload["violation"])
        reason = words(payload["reason"], 500) if payload.get("reason") not in (None, "") else ""
        with self.workspace.transaction(write=True) as db:
            session = self.read(db, session_id)
            session.decide(report_id, violation, reason, time())
            self.save(db, session)
        self.notify(session_id, index=True)
        self.signal.set()
        return session.public()

    def start(self):
        self.worker = Thread(target=self.run, name="voting-runner", daemon=True)
        self.worker.start()

    def close(self):
        self.stopping.set()
        self.signal.set()
        with self.watch_lock:
            for waiting in self.watchers.values():
                for changed in waiting:
                    changed.set()
        self.worker.join(timeout=2)

    def run(self):
        while not self.stopping.is_set():
            self.signal.clear()
            try:
                self.tick()
            except Exception as error:
                print(f"投票调度失败：{type(error).__name__}", file=sys.stderr)
            self.signal.wait(0.5)

    def tick(self):
        with self.workspace.transaction() as db:
            ids = [row[0] for row in db.execute("SELECT id FROM voting_sessions WHERE status='running' ORDER BY rowid")]
        for session_id in ids:
            with self.jobs_lock:
                jobs = []
                with self.workspace.transaction(write=True) as db:
                    session = self.read(db, session_id)
                    if session.d["status"] != "running":
                        continue
                    now = time()
                    previous_phase = session.phase
                    changed = session.advance(now)
                    actors = session.actors()
                    working = session.d.setdefault("working", {})
                    for bot in session.d["participants"]:
                        actor = bot["id"]
                        if actor not in actors or actor in session.d["inputs"] or not session.can_retry(actor):
                            continue
                        key = (session_id, session.d["token"], actor)
                        if key in self.running_jobs:
                            continue
                        # Claims from a previous server process are no longer running.
                        if actor in working:
                            del working[actor]
                            changed = True
                        if len(self.running_jobs) + len(jobs) >= 32 or self.stopping.is_set():
                            continue
                        working[actor] = utc(now)
                        jobs.append((key, bot, session.prompt(actor), session.d["deadline"]))
                    visible = session.phase not in PRIVATE_PHASES or session.phase != previous_phase
                    if changed or jobs:
                        self.save(db, session, visible=visible)
                if visible and (changed or jobs):
                    self.notify(session_id, index=session.d["status"] != "running")
                for args in jobs:
                    key = args[0]
                    self.running_jobs.add(key)
                    try:
                        Thread(target=self.work, args=args, daemon=True).start()
                    except RuntimeError:
                        self.running_jobs.discard(key)
                        self.receive(key, None, "未能启动模型请求")
                        self.signal.set()

    def receive(self, key, value, failure):
        session_id, token, actor = key
        with self.workspace.transaction(write=True) as db:
            session = self.read(db, session_id)
            now = time()
            if (session.d["status"] != "running" or session.d["token"] != token or
                    actor in session.d["inputs"] or now >= session.d["deadline"]):
                return
            if not failure:
                try:
                    session.record(actor, value, now)
                except VoteError as error:
                    failure = str(error)
            if failure:
                session.fail(actor, failure, now)
            previous_phase = session.phase
            session.advance(now)
            visible = session.phase not in PRIVATE_PHASES or session.phase != previous_phase
            self.save(db, session, visible=visible)
        if visible:
            self.notify(session_id, index=session.d["status"] != "running")

    def work(self, key, bot, prompt, deadline):
        try:
            # A stop may have been committed after tick reserved this job but before
            # its worker got scheduled. Do not send a model request for a stale claim.
            session_id, token, actor = key
            with self.workspace.transaction() as db:
                current = self.read(db, session_id).d
                if (self.stopping.is_set() or current["status"] != "running" or current["token"] != token
                        or actor not in current.get("working", {}) or actor in current["inputs"]):
                    return
            remaining = deadline - time()
            if remaining <= 0:
                return
            value, failure = None, None
            try:
                raw = self.workspace.models.voting_action(bot, prompt, timeout=remaining)
                if raw.startswith("\x60\x60\x60") and raw.endswith("\x60\x60\x60"):
                    raw = raw[raw.find("\n") + 1:-3].strip()
                value = json.loads(raw)
            except (ValueError, TypeError):
                failure = "模型输出不是有效 JSON"
            except ModelError:
                failure = "模型调用失败"
            except Exception as error:
                print(f"投票模型请求失败：{type(error).__name__}", file=sys.stderr)
                failure = "模型调用失败"
            self.receive(key, value, failure)
        except Exception as error:
            print(f"投票模型任务失败：{type(error).__name__}", file=sys.stderr)
        finally:
            with self.jobs_lock:
                self.running_jobs.remove(key)
            self.signal.set()
