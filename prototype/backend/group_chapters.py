"""Group chapter boundaries, searchable directory and original message pages."""
import json
from threading import Event, Thread
from uuid import uuid4

from api_fields import ApiError, now, text_field
from group_context import recall, search_terms
from models import context_excerpt

PAGE_SIZE = 20
RECENT_ROUNDS = 10
SUMMARY_ROUNDS = 10
FIELDS = ("id", "group_id", "title", "summary", "start_sequence", "end_sequence",
          "status", "created_at", "event_key")


def install(db):
    db.execute("""CREATE TABLE IF NOT EXISTS group_chapters (
        id TEXT PRIMARY KEY, group_id TEXT NOT NULL, title TEXT NOT NULL, summary TEXT NOT NULL,
        start_sequence INTEGER NOT NULL, end_sequence INTEGER NOT NULL, status TEXT NOT NULL,
        created_at TEXT NOT NULL, event_key TEXT,
        UNIQUE(group_id, end_sequence), UNIQUE(group_id, event_key))""")
    db.execute("""CREATE TRIGGER IF NOT EXISTS invalidate_chapter_after_delete AFTER DELETE ON messages
                  BEGIN UPDATE group_chapters SET title='群聊章节', summary='', status='failed'
                  WHERE group_id=OLD.conversation_id AND OLD.sequence BETWEEN start_sequence AND end_sequence;
                  END""")


def chapter_record(row):
    return dict(zip(FIELDS, row))


def public(chapter):
    row = {k: chapter[k] for k in FIELDS if k not in {"event_key", "group_id"}}
    if row["status"] == "running":
        row["status"] = "pending"
    return row


def seal(db, group_id, title="", *, event_key=None, before=None):
    if event_key:
        existing = db.execute("SELECT * FROM group_chapters WHERE group_id=? AND event_key=?",
                              (group_id, event_key)).fetchone()
        if existing:
            return chapter_record(existing)
    last = db.execute("SELECT COALESCE(MAX(end_sequence),0) FROM group_chapters WHERE group_id=?",
                      (group_id,)).fetchone()[0]
    first, end = db.execute("""SELECT MIN(sequence),MAX(sequence) FROM messages
                              WHERE conversation_id=? AND sequence>? AND (? IS NULL OR sequence<?)
                              AND role IN ('user','bot')""", (group_id, last, before, before)).fetchone()
    if first is None:
        return None
    if not title:
        raw, = db.execute("SELECT payload FROM messages WHERE sequence=?", (first,)).fetchone()
        title = context_excerpt(" ".join(json.loads(raw)["text"].split()), 80) or "群聊章节"
    item = (uuid4().hex, group_id, title, "", first, end, "pending", now(), event_key)
    db.execute("INSERT INTO group_chapters VALUES (?,?,?,?,?,?,?,?,?)", item)
    return chapter_record(item)


def rolling_boundaries(db, groups):
    for group in groups:
        group_id = group["id"]
        rows = db.execute("""SELECT sequence FROM messages WHERE conversation_id=? AND role='user'
            AND sequence>COALESCE((SELECT MAX(end_sequence) FROM group_chapters WHERE group_id=?),0)
            ORDER BY sequence LIMIT ?""", (group_id, group_id, RECENT_ROUNDS + SUMMARY_ROUNDS)).fetchall()
        if len(rows) == RECENT_ROUNDS + SUMMARY_ROUNDS:
            yield group_id, rows[SUMMARY_ROUNDS][0]


def relevant_summaries(db, group_id, query, after, before):
    terms = search_terms(query)
    if not terms:
        return []
    rows = directory(db, group_id, after=after, before=before, query=query)
    return [{k: row[k] for k in ("id", "title", "summary")} for row in rows
            if row["status"] == "ready" and row["summary"]][:2]


def directory(db, group_id, *, after=0, before=None, query="", limit=None):
    rows = db.execute("""SELECT * FROM group_chapters WHERE group_id=? AND start_sequence>?
                         AND (? IS NULL OR end_sequence<?) ORDER BY end_sequence DESC""",
                      (group_id, after, before, before))
    entries = [public(chapter_record(row)) for row in rows]
    if query:
        terms = search_terms(query)
        if terms:
            def relevance(chapter):
                text = (chapter["title"] + " " + chapter["summary"]).casefold()
                return sum(term in text for term in terms)
            entries = sorted((row for row in entries if relevance(row)), key=relevance, reverse=True)
    return entries[:limit] if limit else entries


def original_page(db, group_id, chapter_id, cursor=0, *, after=0, before=None, for_model=False):
    row = db.execute("""SELECT * FROM group_chapters WHERE group_id=? AND id=? AND start_sequence>?
                         AND (? IS NULL OR end_sequence<?)""", (group_id, chapter_id, after, before, before)).fetchone()
    if not row:
        raise ApiError("当前群聊找不到该章节", 404)
    chapter = chapter_record(row)
    limit = 8 if for_model else PAGE_SIZE
    rows = db.execute("""SELECT sequence,payload FROM messages WHERE conversation_id=?
                        AND sequence BETWEEN ? AND ? AND sequence>? AND role IN ('user','bot')
                        ORDER BY sequence LIMIT ?""",
                      (group_id, chapter["start_sequence"], chapter["end_sequence"], cursor, limit + 1)).fetchall()
    messages = []
    for sequence, raw in rows[:limit]:
        msg = json.loads(raw)
        messages.append({**{k: msg.get(k) for k in ("id", "role", "bot_id", "text", "created_at")}, "sequence": sequence})
    next_after = messages[-1]["sequence"] if len(rows) > limit else None
    return {"chapter": public(chapter), "messages": messages, "next_after": next_after}


def vote_archives(db, group_id, after, before, query="", vote_id=None):
    bounds = [None, None]
    for index, sequence in enumerate((after, before)):
        if sequence:
            row = db.execute("SELECT payload FROM messages WHERE conversation_id=? AND sequence<=? ORDER BY sequence DESC LIMIT 1",
                             (group_id, sequence)).fetchone()
            bounds[index] = json.loads(row[0]).get("created_at") if row else None
    if (after and bounds[0] is None) or bounds[1] is None:
        return []
    rows = db.execute("""SELECT payload FROM voting_sessions WHERE group_id=? AND status='complete'
                         AND (? IS NULL OR id=?) ORDER BY rowid DESC""", (group_id, vote_id, vote_id))
    terms = search_terms(query)
    results = []
    for (raw,) in rows:
        vote = json.loads(raw)
        completion = vote.get("completed_at") or vote.get("created_at")
        if not completion or completion >= bounds[1] or (bounds[0] and vote.get("created_at", "") <= bounds[0]):
            continue
        if terms and not any(term in vote["topic"].casefold() for term in terms) and not any(term in query for term in ("投票", "表决", "表态")):
            continue
        results.append(vote)
        if len(results) == 8:
            break
    return results


def model_directory(db, group_id, after, before, query):
    entries = directory(db, group_id, after=after, before=before, query=query, limit=8)
    archived_votes = vote_archives(db, group_id, after, before, query)
    votes = [{"id": f"vote:{v['id']}", "title": v["topic"], "kind": "vote"} for v in archived_votes]
    if query:
        matches = entries[:6] + votes[:3]
        if not matches:
            # Existing groups may not have closed their first chapter yet.
            return {"chapters": [{"id": f"message:{row['message_id']}", "kind": "message",
                                  "title": context_excerpt(row["text"], 120)}
                                 for row in recall(db, group_id, query, after, before, [])]}
        return {"chapters": matches}
    return {"chapters": entries[:6] + votes[:2]}


def public_vote(raw):
    from voting import VotingSession
    view = VotingSession(raw).model_view()
    return {k: view[k] for k in ("topic", "result", "items", "challenges", "replies", "revisions") if k in view}


def bounded_cursor(value):
    if type(value) is not int or not 0 <= value < 10**18:
        raise ApiError("章节游标无效")
    return value


def message_part(db, group_id, message_id, offset, after, before):
    row = db.execute("""SELECT payload FROM messages WHERE conversation_id=? AND id=?
                       AND sequence>? AND sequence<? AND role IN ('user','bot')""",
                     (group_id, message_id, after, before)).fetchone()
    if not row:
        raise ApiError("找不到该范围内的群聊消息", 404)
    text = json.loads(row[0])["text"]
    return {"message_id": message_id, "text": text[offset:offset + 3000], "offset": offset,
            "next_offset": offset + 3000 if offset + 3000 < len(text) else None}


def read_for_model(db, group_id, payload, after, before):
    chapter_id = text_field(payload.get("chapter_id"), "章节编号", 100)
    if chapter_id.startswith("message:"):
        return message_part(db, group_id, chapter_id.removeprefix("message:"),
                            bounded_cursor(payload.get("offset", 0)), after, before)
    if chapter_id.startswith("vote:"):
        votes = vote_archives(db, group_id, after, before, vote_id=chapter_id.removeprefix("vote:"))
        if not votes:
            raise ApiError("当前群聊找不到该投票档案", 404)
        return {"vote": public_vote(votes[0])}
    cursor = bounded_cursor(payload.get("after", 0))
    page = original_page(db, group_id, chapter_id, cursor, after=after, before=before, for_model=True)
    chapter = page["chapter"]
    if payload.get("message_id") is not None:
        message_id = text_field(payload["message_id"], "原消息编号", 100)
        offset = bounded_cursor(payload.get("offset", 0))
        return message_part(db, group_id, message_id, offset,
                            chapter["start_sequence"] - 1, chapter["end_sequence"] + 1)
    for message in page["messages"]:
        text = message["text"]
        if len(text) > 1400:
            message.update(text=text[:1400], next_offset=1400)
    if not cursor:
        event = db.execute("SELECT event_key FROM group_chapters WHERE id=?", (chapter_id,)).fetchone()[0]
        if event and event.startswith("vote:"):
            votes = vote_archives(db, group_id, after, before, vote_id=event.removeprefix("vote:"))
            if votes:
                page["vote"] = public_vote(votes[0])
    return page


def ten_rounds(db, group_id, after, before):
    roots = db.execute("""SELECT id,sequence FROM messages WHERE conversation_id=? AND role='user'
                          AND sequence>? AND sequence<? ORDER BY sequence DESC LIMIT ?""",
                       (group_id, after, before, RECENT_ROUNDS)).fetchall()
    if not roots:
        return []
    ids = [row[0] for row in roots]
    markers = ",".join("?" for _ in ids)
    # Replies tied to an older excluded root stay out. Legacy unlinked replies use their time of arrival.
    return db.execute(f"""SELECT sequence,payload FROM messages WHERE conversation_id=? AND sequence>=? AND sequence<?
                          AND (role='user' OR (role='bot' AND (reply_to IS NULL OR reply_to IN ({markers}))))
                          ORDER BY sequence""", (group_id, roots[-1][1], before, *ids)).fetchall()


def model_tool(name, description, properties, required=()):
    return {"type": "function", "function": {"name": name, "description": description,
            "parameters": {"type": "object", "properties": properties, "required": list(required)}}}


TOOLS = [
    model_tool("group_chapter_search", "搜索当前群聊的历史章节目录。返回章节标题和摘要，适合追溯旧决定。",
               {"query": {"type": "string"}}),
    model_tool("group_chapter_read", "阅读当前群某章节原文页。使用目录返回的章节 ID，续读传 next_after。",
               {"chapter_id": {"type": "string"}, "after": {"type": "integer"},
                "message_id": {"type": "string"}, "offset": {"type": "integer"}}, ("chapter_id",)),
]
TOOL_NAMES = {tool["function"]["name"] for tool in TOOLS}


def summary_material(records):
    messages = [json.loads(raw) for (raw,) in records]

    def spread(indices, limit):
        if len(indices) <= limit:
            return indices
        step = (len(indices) - 1) / (limit - 1)
        return [indices[round(i * step)] for i in range(limit)]

    user = spread([index for index, row in enumerate(messages) if row["role"] == "user"], 14)
    bots = spread([index for index, row in enumerate(messages) if row["role"] == "bot"], 10)
    return [{"角色": messages[i]["role"], "摘录": context_excerpt(messages[i]["text"], 480 if i in user else 300)}
            for i in sorted(user + bots)]


class ChapterWorker:
    def __init__(self, workspace):
        self.ws = workspace
        self.stop = Event()
        self.thread = None

    def start(self):
        with self.ws.transaction(write=True) as db:
            # A submitted model call cannot be safely replayed after an interrupted process.
            db.execute("UPDATE group_chapters SET status='failed' WHERE status='running'")
        self.thread = Thread(target=self.run, name="group-chapter-summary", daemon=True)
        self.thread.start()

    def close(self):
        self.stop.set()

    def run(self):
        while not self.stop.is_set():
            try:
                if self.process_one():
                    continue
            except Exception as error:
                print(f"章节摘要任务异常（{type(error).__name__}）", flush=True)
            self.stop.wait(1)

    def process_one(self):
        with self.ws.transaction() as db:
            pending = db.execute("SELECT 1 FROM group_chapters WHERE status='pending' LIMIT 1").fetchone()
            if not pending and not next(rolling_boundaries(db, self.ws.read_workspace(db)["groups"]), None):
                return False
        with self.ws.transaction(write=True) as db:
            row = db.execute("SELECT * FROM group_chapters WHERE status='pending' ORDER BY rowid LIMIT 1").fetchone()
            if not row:
                boundary = next(rolling_boundaries(db, self.ws.read_workspace(db)["groups"]), None)
                if not boundary:
                    return False
                group_id, before = boundary
                seal(db, group_id, before=before)
                row = db.execute("SELECT * FROM group_chapters WHERE status='pending' ORDER BY rowid LIMIT 1").fetchone()
                if not row:
                    return False
            chapter = chapter_record(row)
            db.execute("UPDATE group_chapters SET status='running' WHERE id=?", (chapter["id"],))
            data = self.ws.read_workspace(db)
            roster = next((g["member_ids"] for g in data["groups"] if g["id"] == chapter["group_id"]), [])
            bots = {row["id"]: row for row in data["bots"]}
            configured = {row["id"] for row in self.ws.models.public() if not row.get("demo")}
            bot = next((bots[actor] for actor in roster if actor in bots
                        and bots[actor].get("model_id") in configured), None)
            records = db.execute("""SELECT payload FROM messages WHERE conversation_id=? AND sequence BETWEEN ? AND ?
                                  AND role IN ('user','bot') ORDER BY sequence""",
                                 (chapter["group_id"], chapter["start_sequence"], chapter["end_sequence"])).fetchall()
        title, summary, status = chapter["title"], "", "failed"
        if bot and records:
            try:
                material = summary_material(records)
                prompt = ('这是同一群聊已归档的一段旧对话。只记录这段对话的新进展。'
                          '保留用户明确提出的约束、当时作出的决定和未决问题。区分建议与决定，'
                          '已经更正的内容以这段的最后一次明确说明为准。返回 {"title":"短标题","summary":"不超过400字"}。\n'
                          + json.dumps({"主题提示": title, "消息总数": len(records), "摘录": material},
                                       ensure_ascii=False, separators=(",", ":")))
                raw = self.ws.models.proposal_action(bot, prompt, 45).strip()
                if raw.startswith("\x60\x60\x60") and raw.endswith("\x60\x60\x60") and "\n" in raw:
                    raw = raw.split("\n", 1)[1][:-3].strip()
                result = json.loads(raw)
                candidate_title = text_field(result.get("title"), "章节标题", 80)
                summary = text_field(result.get("summary"), "章节摘要", 400)
                title, status = candidate_title, "ready"
            except Exception as error:
                print(f"章节摘要生成失败（{type(error).__name__}）", flush=True)
        if self.stop.is_set():
            return True
        with self.ws.transaction(write=True) as db:
            db.execute("UPDATE group_chapters SET title=?,summary=?,status=? WHERE id=? AND status='running'",
                       (title, summary, status, chapter["id"]))
        return True
