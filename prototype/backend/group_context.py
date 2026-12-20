"""Confirmed facts and exact, group-scoped excerpts for model context."""
import json
import re
from uuid import uuid4

from api_fields import ApiError, now, text_field
from group_evidence import pointer

KINDS = {"goal", "constraint", "decision"}
RECALL = re.compile(r"按(?:我们)?之前(?:说过的|说的|提到的|约定的)?|之前(?:提到|说过|讲过)|上次|此前|前面(?:提到|说过)|以前|as discussed|previously", re.I)
COMMON = {"这个", "那个", "一下", "继续", "之前", "需要", "怎么", "还是", "我们", "帮我", "方案", "具体", "设计", "记录", "回查", "说的"}
ITEM_FIELDS = "id, kind, text, source_message_id, status, replaces_id, created_at"


def install(db):
    db.execute("""CREATE TABLE IF NOT EXISTS group_context_items (
        id TEXT PRIMARY KEY, group_id TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL,
        source_message_id TEXT NOT NULL, status TEXT NOT NULL, replaces_id TEXT, created_at TEXT NOT NULL)""")
    db.execute("CREATE INDEX IF NOT EXISTS group_context_scope ON group_context_items (group_id, status)")
    db.execute("CREATE INDEX IF NOT EXISTS group_context_origin ON group_context_items (source_message_id)")
    db.execute("""CREATE TRIGGER IF NOT EXISTS remove_context_with_source AFTER DELETE ON messages
        BEGIN DELETE FROM group_context_items WHERE source_message_id=OLD.id; END""")


def source(db, group_id, message_id):
    row = db.execute("""SELECT sequence, payload FROM messages WHERE conversation_id=?
                        AND id=? AND role IN ('user','bot')""", (group_id, message_id)).fetchone()
    if row is None:
        raise ApiError("找不到当前群聊的原消息", 404)
    sequence, raw = row
    message = json.loads(raw)
    return {**{k: message.get(k) for k in ("id", "role", "bot_id", "text", "created_at")}, "sequence": sequence}


def items(db, group_id):
    columns = ITEM_FIELDS.split(", ")
    rows = db.execute(f"SELECT {ITEM_FIELDS} FROM group_context_items WHERE group_id=? ORDER BY rowid DESC", (group_id,))
    return [dict(zip(columns, row)) for row in rows]


def confirm(db, group_id, payload):
    kind = payload.get("kind")
    if not isinstance(kind, str) or kind not in KINDS:
        raise ApiError("确认项类型必须是目标、约束或决定")
    message_id = text_field(payload.get("source_message_id"), "原消息编号", 100)
    message = source(db, group_id, message_id)
    text = text_field(payload.get("text", message["text"]), "确认内容", 800)
    if text not in message["text"]:
        raise ApiError("确认内容须为同一条原消息中的连续原文")
    replaces = payload.get("replaces_id")
    if replaces is not None:
        replaces = text_field(replaces, "替换项编号", 100)
    existing = next((row for row in items(db, group_id) if row["status"] == "active" and row["kind"] == kind
                     and row["source_message_id"] == message_id and row["text"] == text and row["replaces_id"] == replaces), None)
    if existing:
        return existing
    if replaces:
        changed = db.execute("""UPDATE group_context_items SET status='superseded'
                                WHERE group_id=? AND id=? AND kind=? AND status='active'""",
                             (group_id, replaces, kind)).rowcount
        if not changed:
            raise ApiError("原确认项已失效或类型不同，请刷新后重试", 409)
    item = {"id": uuid4().hex, "kind": kind, "text": text, "source_message_id": message_id,
            "status": "active", "replaces_id": replaces, "created_at": now()}
    db.execute("""INSERT INTO group_context_items
                 (id, kind, text, source_message_id, status, replaces_id, created_at, group_id)
                 VALUES (:id, :kind, :text, :source_message_id, :status, :replaces_id, :created_at, :group_id)""",
               {**item, "group_id": group_id})
    return item


def revoke(db, group_id, item_id):
    row = next((row for row in items(db, group_id) if row["id"] == item_id), None)
    if row is None:
        raise ApiError("找不到确认项", 404)
    if row["status"] != "active":
        return row
    db.execute("UPDATE group_context_items SET status='revoked' WHERE group_id=? AND id=?", (group_id, item_id))
    return {**row, "status": "revoked"}


def search_terms(text):
    words = re.findall(r"[\u3400-\u9fff]+|[a-z0-9_]{3,}", RECALL.sub(" ", text[:1500]).casefold())
    terms = []
    for word in words:
        if re.fullmatch(r"[a-z0-9_]+", word):
            terms.append(word)
        else:
            terms.extend(word[i:i+2] for i in range(len(word) - 1))
    return list(dict.fromkeys(term for term in terms if term not in COMMON))[:24]


def recall(db, group_id, query, after, before, exclude, *, include_confirmed=False, excerpt_size=800,
           with_source=False):
    terms = search_terms(query)
    if not terms:
        return []
    # Group and sequence bounds use the conversation index before scoring the message text.
    points = " + ".join("CASE WHEN instr(body, ?) > 0 THEN 1 ELSE 0 END" for _ in terms)
    skip = sorted(set(exclude))
    exclusion = f"AND id NOT IN ({','.join('?' for _ in skip)})" if skip else ""
    confirmed_filter = "" if include_confirmed else """AND NOT EXISTS (
        SELECT 1 FROM group_context_items c
        WHERE c.group_id=messages.conversation_id AND c.source_message_id=messages.id)"""
    rows = db.execute(f"""WITH eligible AS (
        SELECT id, role, sequence, payload, lower(json_extract(payload, '$.text')) AS body
        FROM messages WHERE conversation_id=? AND sequence>? AND sequence<?
        AND role IN ('user','bot') {exclusion}
        {confirmed_filter}
    ), ranked AS (SELECT *, {points} AS score FROM eligible)
    SELECT sequence, payload FROM ranked WHERE score>=?
    ORDER BY score DESC, role='user' DESC, sequence DESC LIMIT 3""",
                      (group_id, after, before, *skip, *terms, min(2, len(terms)))).fetchall()
    result = []
    for sequence, raw in rows:
        message = json.loads(raw)
        text = message["text"]
        # Use original character offsets for the excerpt, even if Unicode lowercasing expands characters.
        if len(text) > excerpt_size:
            positions = [match.start() for match in re.finditer("|".join(map(re.escape, terms)), text, flags=re.I)]
            left = start = best = 0
            for right, position in enumerate(positions):
                while position - positions[left] > excerpt_size * 3 // 4:
                    left += 1
                if right - left + 1 > best:
                    start, best = max(0, positions[left] - min(110, excerpt_size // 4)), right - left + 1
        else:
            start = 0
        excerpt = text[start:start + excerpt_size]
        result.append({"message_id": message["id"], "role": message["role"], "bot_id": message.get("bot_id"),
                       "sequence": sequence, "text": excerpt, "start": start, "partial": len(excerpt) != len(text)})
        if with_source:
            result[-1]["source"] = pointer(message["id"], text, start, start + len(excerpt))
    return result


def assemble(db, group_id, current, after, excluded=(), *, confirmed_only=False):
    confirmed = []
    rows = db.execute("""SELECT item.id, item.kind, item.text, item.source_message_id, message.payload
                         FROM group_context_items item JOIN messages message
                           ON message.id=item.source_message_id AND message.conversation_id=item.group_id
                         WHERE item.group_id=? AND item.status='active' AND message.sequence>? AND message.sequence<=?
                         ORDER BY item.rowid""", (group_id, after, current["sequence"]))
    for item_id, kind, text, message_id, payload in rows:
        if text in json.loads(payload)["text"]:
            confirmed.append({"id": item_id, "kind": kind, "text": text, "source_message_id": message_id})
    context = {"confirmed": confirmed} if confirmed else {}
    if confirmed_only:
        return context
    results = recall(db, group_id, current["text"], after, current["sequence"], excluded)
    if results:
        context["recall"] = results
    elif RECALL.search(current["text"]):
        context["recall_unmatched"] = True
    return context
