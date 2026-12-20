"""Group chapter boundaries, searchable directory and original message pages."""
import json
from itertools import islice
from threading import Event, Thread
from urllib.error import URLError
from uuid import uuid4

from api_fields import ApiError, now, text_field
from group_context import recall, search_terms
from models import ModelError, ModelTransientError, context_excerpt
import group_evidence

PAGE_SIZE = 20
MODEL_PAGE_SIZE = 8
PAGE_TEXT_LIMIT = 1400
MESSAGE_PART_SIZE = 3000
RECENT_ROUNDS = 10
SUMMARY_ROUNDS = 10
SETTINGS_DEFAULTS = {"enabled": True, "model_id": None, "recent_rounds": RECENT_ROUNDS, "batch_rounds": SUMMARY_ROUNDS}
FIELDS = ("id", "group_id", "title", "summary", "start_sequence", "end_sequence",
          "status", "created_at", "event_key", "error_code", "attempts")

SUMMARY_ERRORS = {
    "unknown": ("历史任务未记录失败原因", None),
    "source_changed": ("章节原文已修改或删除", False),
    "interrupted": ("摘要任务被服务重启中断", True),
    "no_model": ("章节没有可调用的总结模型", True),
    "no_messages": ("章节已无可总结的消息", False),
    "model_unavailable": ("总结模型请求暂时失败", True),
    "timeout": ("总结模型请求超时", True),
    "model_error": ("总结模型请求失败", None),
    "invalid_summary": ("模型返回的标题或摘要未通过校验", True),
    "internal": ("生成摘要时发生内部错误", None),
}


def summary_settings(data):
    return {**SETTINGS_DEFAULTS, **data.get("groupSummarySettings", {})}


def settings_from_db(db):
    raw, = db.execute("SELECT payload FROM workspace WHERE id=1").fetchone()
    return summary_settings(json.loads(raw))


def update_settings(data, payload, model_ids):
    if set(payload) - SETTINGS_DEFAULTS.keys():
        raise ApiError("存在未知的自动总结设置字段")
    updated = {**summary_settings(data), **payload}
    if type(updated["enabled"]) is not bool:
        raise ApiError("自动总结开关必须是布尔值")
    for name, label, maximum in (("recent_rounds", "保留轮数", 30), ("batch_rounds", "每批总结轮数", 50)):
        if type(updated[name]) is not int or not 1 <= updated[name] <= maximum:
            raise ApiError(f"{label}必须为 1 至 {maximum} 的整数")
    model_id = updated["model_id"]
    if "model_id" in payload and model_id is not None and (not isinstance(model_id, str) or model_id not in model_ids):
        raise ApiError("请选择已配置的模型")
    data["groupSummarySettings"] = updated
    return updated


def install(db):
    db.execute("""CREATE TABLE IF NOT EXISTS group_chapters (
        id TEXT PRIMARY KEY, group_id TEXT NOT NULL, title TEXT NOT NULL, summary TEXT NOT NULL,
        start_sequence INTEGER NOT NULL, end_sequence INTEGER NOT NULL, status TEXT NOT NULL,
        created_at TEXT NOT NULL, event_key TEXT, error_code TEXT,
        UNIQUE(group_id, end_sequence), UNIQUE(group_id, event_key))""")
    if not any(row[1] == "error_code" for row in db.execute("PRAGMA table_info(group_chapters)")):
        db.execute("ALTER TABLE group_chapters ADD COLUMN error_code TEXT")
        db.execute("DROP TRIGGER IF EXISTS invalidate_chapter_after_delete")
    if not any(row[1] == "attempts" for row in db.execute("PRAGMA table_info(group_chapters)")):
        db.execute("ALTER TABLE group_chapters ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0")
    group_evidence.install(db)
    db.execute("""CREATE TRIGGER IF NOT EXISTS invalidate_chapter_after_delete AFTER DELETE ON messages
                  WHEN OLD.role IN ('user','bot')
                  BEGIN UPDATE group_chapters SET title='群聊章节', summary='', status='failed',
                                                  error_code='source_changed'
                  WHERE group_id=OLD.conversation_id AND OLD.sequence BETWEEN start_sequence AND end_sequence;
                  END""")
    db.execute("""CREATE TRIGGER IF NOT EXISTS invalidate_chapter_after_edit AFTER UPDATE OF payload ON messages
                  WHEN OLD.role IN ('user','bot') AND
                       json_extract(OLD.payload,'$.text') IS NOT json_extract(NEW.payload,'$.text')
                  BEGIN UPDATE group_chapters SET title='群聊章节', summary='', status='failed',
                                                  error_code='source_changed'
                  WHERE group_id=OLD.conversation_id AND OLD.sequence BETWEEN start_sequence AND end_sequence;
                  END""")


def chapter_record(row):
    return dict(zip(FIELDS, row))


def public(chapter):
    row = {k: chapter[k] for k in FIELDS if k not in {"event_key", "group_id", "error_code", "attempts"}}
    if row["status"] == "running":
        row["status"] = "pending"
    if row["status"] == "failed":
        code = chapter["error_code"] or "unknown"
        description, retryable = SUMMARY_ERRORS[code]
        row["error"] = {"stage": "summary", "code": code, "message": description,
                        "retryable": retryable, "attempts": chapter["attempts"]}
    return row


def seal(db, group_id, title="", *, event_key=None, before=None):
    if not settings_from_db(db)["enabled"]:
        return None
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
    item = (uuid4().hex, group_id, title, "", first, end, "pending", now(), event_key, None, 0)
    db.execute("INSERT INTO group_chapters VALUES (?,?,?,?,?,?,?,?,?,?,?)", item)
    return chapter_record(item)


def rolling_boundaries(db, groups, settings=None):
    config = SETTINGS_DEFAULTS if settings is None else settings
    batch = config["batch_rounds"]
    required = config["recent_rounds"] + batch
    for group in groups:
        group_id = group["id"]
        rows = db.execute("""SELECT sequence FROM messages WHERE conversation_id=? AND role='user'
            AND sequence>COALESCE((SELECT MAX(end_sequence) FROM group_chapters WHERE group_id=?),0)
            ORDER BY sequence LIMIT ?""", (group_id, group_id, required)).fetchall()
        if len(rows) == required:
            yield group_id, rows[batch][0]


def relevant_summaries(db, group_id, query, after, before, *, visible_before=None):
    terms = search_terms(query)
    if not terms:
        return []
    rows = directory(db, group_id, after=after, before=before, query=query)
    result = []
    for row in rows:
        if row["status"] != "ready" or not row["summary"]:
            continue
        notes = group_evidence.chapter_notes(db, group_id, row["start_sequence"], row["end_sequence"],
                                             after, visible_before or before)
        result.append({**{k: row[k] for k in ("id", "title", "summary")}, **notes})
        if len(result) == 2:
            break
    return result


def directory(db, group_id, *, after=0, before=None, query="", limit=None):
    rows = db.execute("""SELECT * FROM group_chapters WHERE group_id=? AND start_sequence>?
                         AND (? IS NULL OR end_sequence<?) ORDER BY end_sequence DESC""",
                      (group_id, after, before, before))
    entries = [public(chapter_record(row)) for row in rows]
    if query:
        terms = search_terms(query)
        if not terms:
            return []

        def relevance(chapter):
            text = (chapter["title"] + " " + chapter["summary"]).casefold()
            return sum(term in text for term in terms)
        entries = sorted((row for row in entries if relevance(row)), key=relevance, reverse=True)
    return entries[:limit] if limit else entries


def visible_chapter(db, group_id, chapter_id, after, before):
    row = db.execute("""SELECT * FROM group_chapters WHERE group_id=? AND id=? AND start_sequence>?
                         AND (? IS NULL OR end_sequence<?)""", (group_id, chapter_id, after, before, before)).fetchone()
    if not row:
        raise ApiError("当前群聊找不到该章节", 404)
    return chapter_record(row)


def original_page(db, group_id, chapter_id, cursor=0, *, after=0, before=None, for_model=False):
    chapter = visible_chapter(db, group_id, chapter_id, after, before)
    limit = MODEL_PAGE_SIZE if for_model else PAGE_SIZE
    rows = db.execute("""SELECT sequence,id,payload FROM messages WHERE conversation_id=?
                        AND sequence BETWEEN ? AND ? AND sequence>? AND role IN ('user','bot')
                        ORDER BY sequence LIMIT ?""",
                      (group_id, chapter["start_sequence"], chapter["end_sequence"], cursor, limit + 1)).fetchall()
    messages = []
    for sequence, message_id, raw in rows[:limit]:
        msg = json.loads(raw)
        messages.append({**{k: msg.get(k) for k in ("role", "bot_id", "text", "created_at")},
                         "id": message_id, "sequence": sequence})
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


def search_originals(db, group_id, query, after, before):
    results = [{"id": f"message:{row['message_id']}", "kind": "message",
             "title": f"原文消息 #{row['sequence']}", "sequence": row["sequence"],
             "role": row["role"], "bot_id": row["bot_id"],
             "match_excerpt": row["text"], "excerpt_type": "window", "source": row["source"]}
            for row in recall(db, group_id, query, after, before, [], include_confirmed=True,
                              excerpt_size=240, with_source=True)]
    for result in results:
        root = db.execute("""SELECT q.id FROM messages m JOIN messages q ON
            q.conversation_id=m.conversation_id AND (q.id=m.reply_to OR q.id=m.id)
            WHERE m.id=? AND m.conversation_id=? AND q.role='user' AND q.sequence>? AND q.sequence<?""",
            (result["source"]["message_id"], group_id, after, before)).fetchone()
        if root:
            result["round_id"] = f"round:{root[0]}"
    return results


def model_directory(db, group_id, after, before, query, *, chapter_id=None, start_sequence=None,
                    end_sequence=None):
    if chapter_id is not None or start_sequence is not None or end_sequence is not None:
        if not query:
            raise ApiError("限定原文检索范围时，请提供关键词 query")
        if start_sequence is not None:
            start_sequence = bounded_cursor(start_sequence)
        if end_sequence is not None:
            end_sequence = bounded_cursor(end_sequence)
        if start_sequence is not None and end_sequence is not None and start_sequence > end_sequence:
            raise ApiError("起始序号不能大于结束序号")
        if chapter_id is not None:
            chapter = visible_chapter(db, group_id, text_field(chapter_id, "章节编号", 100), after, before)
            after = chapter["start_sequence"] - 1
            before = chapter["end_sequence"] + 1
        if start_sequence is not None:
            after = max(after, start_sequence - 1)
        if end_sequence is not None:
            before = min(before, end_sequence + 1)
        return {"chapters": search_originals(db, group_id, query, after, before)}

    if query and not search_terms(query):
        return {"chapters": []}
    entries = directory(db, group_id, after=after, before=before, query=query, limit=8)
    for entry in entries[:6]:
        count, = db.execute("""SELECT COUNT(*) FROM messages WHERE conversation_id=?
                               AND sequence BETWEEN ? AND ? AND role IN ('user','bot')""",
                            (group_id, entry["start_sequence"], entry["end_sequence"])).fetchone()
        entry.update(message_count=count, page_count=(count + MODEL_PAGE_SIZE - 1) // MODEL_PAGE_SIZE)
        entry.update(group_evidence.chapter_notes(db, group_id, entry["start_sequence"],
                     entry["end_sequence"], after, before))
    archived_votes = vote_archives(db, group_id, after, before, query)
    votes = [{"id": f"vote:{v['id']}", "title": v["topic"], "kind": "vote"} for v in archived_votes]
    if query:
        return {"chapters": entries[:6] + votes[:3] + search_originals(db, group_id, query, after, before)}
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
    end = offset + MESSAGE_PART_SIZE
    return {"message_id": message_id, "text": text[offset:end], "offset": offset,
            "next_offset": end if end < len(text) else None}


def read_message(db, group_id, chapter_id, message_id, offset, after, before):
    part = message_part(db, group_id, message_id, offset, after, before)
    part["continuation"] = message_continuation(chapter_id, message_id, part["next_offset"])
    return part


def message_continuation(chapter_id, message_id, offset):
    if offset is None:
        return None
    if chapter_id.startswith("message:"):
        return {"chapter_id": chapter_id, "offset": offset}
    return {"chapter_id": chapter_id, "message_id": message_id, "offset": offset}


def read_for_model(db, group_id, payload, after, before):
    chapter_id = text_field(payload.get("chapter_id"), "章节编号", 100)
    if chapter_id.startswith("message:"):
        if "after" in payload or "message_id" in payload:
            raise ApiError("读取 message: 档案只需 chapter_id 和可选 offset")
        return read_message(db, group_id, chapter_id, chapter_id.removeprefix("message:"),
                            bounded_cursor(payload.get("offset", 0)), after, before)
    if chapter_id.startswith("vote:"):
        if any(key in payload for key in ("after", "message_id", "offset")):
            raise ApiError("读取 vote: 档案只需 chapter_id")
        votes = vote_archives(db, group_id, after, before, vote_id=chapter_id.removeprefix("vote:"))
        if not votes:
            raise ApiError("当前群聊找不到该投票档案", 404)
        return {"vote": public_vote(votes[0])}
    if chapter_id.startswith("round:"):
        if set(payload) - {"chapter_id", "after"}:
            raise ApiError("读取轮次档案只需 chapter_id 和可选 after")
        return group_evidence.round_view(db, group_id, chapter_id.removeprefix("round:"), after,
                                         before, bounded_cursor(payload.get("after", 0)))
    if "evidence_after" in payload:
        if set(payload) - {"chapter_id", "evidence_after"}:
            raise ApiError("证据目录分页只需 chapter_id 和 evidence_after")
        cursor = bounded_cursor(payload["evidence_after"])
        chapter = visible_chapter(db, group_id, chapter_id, after, before)
        entries = list(islice(group_evidence.candidates(db, group_id, chapter["start_sequence"],
                              chapter["end_sequence"]), cursor, cursor + 9))
        return {"evidence": entries[:8], "next_page": {"chapter_id": chapter_id, "evidence_after": cursor+8}
                if len(entries) > 8 else None}
    if payload.get("message_id") is not None:
        if "after" in payload:
            raise ApiError("续读单条消息请使用 chapter_id、message_id 和 offset，勿同时传 after")
        chapter = visible_chapter(db, group_id, chapter_id, after, before)
        message_id = text_field(payload["message_id"], "原消息编号", 100)
        offset = bounded_cursor(payload.get("offset", 0))
        return read_message(db, group_id, chapter_id, message_id, offset,
                            chapter["start_sequence"] - 1, chapter["end_sequence"] + 1)
    if "offset" in payload or "message_id" in payload:
        raise ApiError("续读章节内的消息必须传 message_id，请使用该消息返回的 continuation")
    cursor = bounded_cursor(payload.get("after", 0))
    page = original_page(db, group_id, chapter_id, cursor, after=after, before=before, for_model=True)
    next_after = page["next_after"]
    page["next_page"] = None if next_after is None else {"chapter_id": chapter_id, "after": next_after}
    for message in page["messages"]:
        text = message["text"]
        if len(text) > PAGE_TEXT_LIMIT:
            message.update(text=text[:PAGE_TEXT_LIMIT], next_offset=PAGE_TEXT_LIMIT,
                           continuation=message_continuation(chapter_id, message["id"], PAGE_TEXT_LIMIT))
        if message["role"] == "user":
            message["round_id"] = f"round:{message['id']}"
    if not cursor:
        event = db.execute("SELECT event_key FROM group_chapters WHERE id=?", (chapter_id,)).fetchone()[0]
        if event and event.startswith("vote:"):
            votes = vote_archives(db, group_id, after, before, vote_id=event.removeprefix("vote:"))
            if votes:
                page["vote"] = public_vote(votes[0])
    return page


def ten_rounds(db, group_id, after, before, limit=RECENT_ROUNDS):
    roots = db.execute("""SELECT id,sequence FROM messages WHERE conversation_id=? AND role='user'
                          AND sequence>? AND sequence<? ORDER BY sequence DESC LIMIT ?""",
                       (group_id, after, before, limit)).fetchall()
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
    model_tool("group_chapter_search", "搜索当前群聊的历史章节和原文。章节提供摘要和原文页数，消息命中提供关键词摘录。"
               "可用章节或序号范围限定原文搜索，此时必须提供 query。",
               {"query": {"type": "string"}, "chapter_id": {"type": "string"},
                "start_sequence": {"type": "integer", "description": "起始消息序号，含本条"},
                "end_sequence": {"type": "integer", "description": "结束消息序号，含本条"}}),
    model_tool("group_chapter_read", "读取当前群章节、轮次、证据目录、单条消息或投票档案。翻页时原样传 next_page；"
               "续读截断消息时原样传该消息的 continuation。返回 null 表示对应内容已读完。"
               "序号可有间隔，章节原文仅包括用户和 Bot 消息，摘要失败也可翻页。",
               {"chapter_id": {"type": "string"},
                "evidence_after": {"type": "integer", "description": "读取证据目录时从 0 开始，按 next_page 续读"},
                "after": {"type": "integer", "description": "上一页的 next_after，排除该序号"},
                "message_id": {"type": "string", "description": "续读章节内被截断的消息时提供"},
                "offset": {"type": "integer", "description": "单条消息的字符偏移，与 after 分开使用"}}, ("chapter_id",)),
    model_tool("group_source_verify", "核对证据指针与群聊原文。返回一致、已改动、已删除或当前不可见。",
               {"source": {"type": "object"}}, ("source",)),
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
            db.execute("UPDATE group_chapters SET status='failed',error_code='interrupted' WHERE status='running'")
            db.execute("UPDATE group_round_state SET status='interrupted' WHERE status='provisional'")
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

    def summarize(self, chapter_id, bot, prompt):
        for attempt in range(2):
            with self.ws.transaction(write=True) as db:
                updated = db.execute("""UPDATE group_chapters SET attempts=attempts+1
                    WHERE id=? AND status='running'""", (chapter_id,))
                if not updated.rowcount:
                    raise ModelError("章节来源已变化")
            try:
                return self.ws.models.proposal_action(bot, prompt, 45).strip()
            except ModelTransientError as error:
                delay = max(1, error.retry_after or 0)
                if attempt or delay > 5 or self.stop.wait(delay):
                    raise

    def process_one(self):
        with self.ws.transaction() as db:
            data = self.ws.read_workspace(db)
            settings = summary_settings(data)
            if not settings["enabled"]:
                return False
            pending = db.execute("SELECT 1 FROM group_chapters WHERE status='pending' LIMIT 1").fetchone()
            if not pending and not next(rolling_boundaries(db, data["groups"], settings), None):
                return False
        configured = {row["id"] for row in self.ws.models.public() if not row.get("demo")}
        with self.ws.transaction(write=True) as db:
            data = self.ws.read_workspace(db)
            settings = summary_settings(data)
            model_id = settings["model_id"]
            if not settings["enabled"] or (model_id is not None and model_id not in configured):
                return False
            row = db.execute("SELECT * FROM group_chapters WHERE status='pending' ORDER BY rowid LIMIT 1").fetchone()
            if not row:
                boundary = next(rolling_boundaries(db, data["groups"], settings), None)
                if not boundary:
                    return False
                group_id, before = boundary
                chapter = seal(db, group_id, before=before)
                if not chapter:
                    return False
            else:
                chapter = chapter_record(row)
            db.execute("UPDATE group_chapters SET status='running' WHERE id=?", (chapter["id"],))
            if model_id is not None:
                bot = {"model_id": model_id}
            else:
                roster = next((group["member_ids"] for group in data["groups"] if group["id"] == chapter["group_id"]), [])
                bots = {row["id"]: row for row in data["bots"]}
                bot = next((bots[actor] for actor in roster if actor in bots and bots[actor].get("model_id") in configured), None)
            records = db.execute("""SELECT payload FROM messages WHERE conversation_id=? AND sequence BETWEEN ? AND ?
                                  AND role IN ('user','bot') ORDER BY sequence""",
                                 (chapter["group_id"], chapter["start_sequence"], chapter["end_sequence"])).fetchall()
            indexed = list(group_evidence.candidates(
                db, chapter["group_id"], chapter["start_sequence"], chapter["end_sequence"]))
        title, summary, status = chapter["title"], "", "failed"
        error_code = "no_messages" if not records else "no_model"
        if bot and records:
            try:
                material = summary_material(records)
                # The live evidence directory keeps the full set. Bound the optional narrative input.
                priority = sorted(indexed, key=lambda item: not item["confirmed"])[:16]
                prompt = ('这是同一群聊已归档的一段旧对话。只记录这段对话的新进展。'
                          '按决定、争议原句、被否决的选项与理由、未决事项组织摘要。缺证据的类别可略过。'
                          '证据候选不是已确定的决定，不能猜测。引用原句须照录，并保留来源编号。'
                          '已经更正的内容以这段的最后一次明确说明为准。返回 {"title":"短标题","summary":"不超过400字"}。\n'
                          + json.dumps({"主题提示": title, "消息总数": len(records), "证据总数": len(indexed),
                                        "优先证据": priority, "摘录": material},
                                       ensure_ascii=False, separators=(",", ":")))
                raw = self.summarize(chapter["id"], bot, prompt)
                if raw.startswith("\x60\x60\x60") and raw.endswith("\x60\x60\x60") and "\n" in raw:
                    raw = raw.split("\n", 1)[1][:-3].strip()
                result = json.loads(raw)
                if not isinstance(result, dict):
                    raise ValueError("摘要结果必须是 JSON 对象")
                candidate_title = text_field(result.get("title"), "章节标题", 80)
                summary = text_field(result.get("summary"), "章节摘要", 400)
                title, status = candidate_title, "ready"
                error_code = None
            except ModelTransientError as error:
                cause = error.__cause__
                if isinstance(cause, URLError):
                    cause = cause.reason
                error_code = "timeout" if isinstance(cause, TimeoutError) else "model_unavailable"
            except ModelError:
                error_code = "model_error"
            except (ValueError, ApiError):
                error_code = "invalid_summary"
            except Exception as error:
                error_code = "internal"
                print(f"章节摘要任务异常（{type(error).__name__}）", flush=True)
        if error_code:
            print(f"章节摘要生成失败（{error_code}）", flush=True)
        if self.stop.is_set():
            return True
        with self.ws.transaction(write=True) as db:
            db.execute("UPDATE group_chapters SET title=?,summary=?,status=?,error_code=? "
                       "WHERE id=? AND status='running'", (title, summary, status, error_code, chapter["id"]))
        return True
