"""Live, group-scoped links from archived discussions to their evidence."""
import json
import re
from hashlib import sha256

from api_fields import ApiError


MARKERS = re.compile("确认|决定|否决|不采纳|暂缓|未决|待确认")


def install(db):
    db.execute("""CREATE TABLE IF NOT EXISTS group_round_state (
        question_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
        status TEXT NOT NULL)""")
    db.execute("""CREATE TRIGGER IF NOT EXISTS delete_group_round AFTER DELETE ON messages
        BEGIN DELETE FROM group_round_state WHERE question_id=OLD.id; END""")
    db.execute("""CREATE TABLE IF NOT EXISTS group_source_deletions (
        group_id TEXT NOT NULL, message_id TEXT NOT NULL, sequence INTEGER NOT NULL,
        PRIMARY KEY(group_id,message_id))""")
    db.execute("""CREATE TRIGGER IF NOT EXISTS remember_deleted_group_source AFTER DELETE ON messages
        WHEN OLD.role IN ('user','bot') AND EXISTS (
            SELECT 1 FROM workspace w, json_each(w.payload,'$.groups') g
            WHERE w.id=1 AND json_extract(g.value,'$.id')=OLD.conversation_id)
        BEGIN INSERT OR IGNORE INTO group_source_deletions
        VALUES (OLD.conversation_id,OLD.id,OLD.sequence); END""")


def start(db, question_id, targets):
    db.execute("INSERT INTO group_round_state VALUES (?,?)",
               (question_id, "provisional" if targets else "sealed"))


def finish(db, question_id, status="sealed"):
    db.execute("UPDATE group_round_state SET status=? WHERE question_id=? AND status='provisional'",
               (status, question_id))


def pointer(message_id, text, start=0, end=None):
    end = len(text) if end is None else end
    return {"message_id": message_id, "offset_unit": "utf8_bytes",
            "start_byte": len(text[:start].encode()), "end_byte": len(text[:end].encode()),
            "source_sha256": sha256(text.encode()).hexdigest(),
            "span_sha256": sha256(text[start:end].encode()).hexdigest()}


def source_status(db, group_id, ref, after, before):
    row = db.execute("""SELECT json_extract(payload,'$.text') FROM messages
        WHERE conversation_id=? AND id=? AND sequence>? AND sequence<? AND role IN ('user','bot')""",
        (group_id, ref["message_id"], after, before)).fetchone()
    if not row:
        deleted = db.execute("""SELECT 1 FROM group_source_deletions
            WHERE group_id=? AND message_id=? AND sequence>? AND sequence<?""",
            (group_id, ref["message_id"], after, before)).fetchone()
        return "deleted" if deleted else "unavailable"
    text = row[0].encode()
    if sha256(text).hexdigest() != ref.get("source_sha256"):
        return "changed"
    start, end = ref.get("start_byte"), ref.get("end_byte")
    if type(start) is not int or type(end) is not int or not 0 <= start <= end <= len(text):
        raise ApiError("原文证据的字节范围无效")
    return "valid" if sha256(text[start:end]).hexdigest() == ref.get("span_sha256") else "changed"


def round_view(db, group_id, question_id, after, before, cursor=0):
    row = db.execute("""SELECT m.sequence, r.status FROM messages m
        LEFT JOIN group_round_state r ON r.question_id=m.id
        WHERE m.id=? AND m.conversation_id=? AND m.role='user' AND m.sequence>? AND m.sequence<?""",
        (question_id, group_id, after, before)).fetchone()
    if not row:
        raise ApiError("当前群聊找不到该轮问题", 404)
    replies = db.execute("""WITH RECURSIVE thread(id,sequence) AS (
        SELECT id,sequence FROM messages WHERE id=?
        UNION ALL
        SELECT m.id,m.sequence FROM messages m JOIN thread t ON m.reply_to=t.id
        WHERE m.conversation_id=? AND m.role='bot' AND m.sequence>t.sequence AND m.sequence<?
    ) SELECT id,sequence FROM thread WHERE sequence>? ORDER BY sequence LIMIT 9""",
        (question_id, group_id, before, max(row[0], cursor))).fetchall()
    return {"question_id": question_id, "status": row[1] or "unknown",
            "replies": [{"id": f"message:{key}", "sequence": sequence} for key, sequence in replies[:8]],
            "next_after": replies[7][1] if len(replies) > 8 else None}


def chapter_notes(db, group_id, start, end, after, before):
    pending, = db.execute("""SELECT COUNT(*) FROM messages m JOIN group_round_state r ON r.question_id=m.id
        WHERE m.conversation_id=? AND m.sequence BETWEEN ? AND ? AND r.status='provisional'""",
        (group_id, start, end)).fetchone()
    supplemental = db.execute("""SELECT q.id,m.id,m.sequence FROM messages q
        JOIN messages m ON m.reply_to=q.id AND m.conversation_id=q.conversation_id
        WHERE q.conversation_id=? AND q.role='user' AND q.sequence BETWEEN ? AND ?
        AND m.role='bot' AND m.sequence>? AND m.sequence>? AND m.sequence<?
        ORDER BY m.sequence DESC LIMIT 8""", (group_id, start, end, end, after, before)).fetchall()
    return {"provisional_rounds": pending, "supplements": [
        {"question_id": question, "id": f"message:{reply}", "sequence": sequence}
        for question, reply, sequence in supplemental]}


def candidates(db, group_id, start, end):
    confirmed = {}
    for kind, message_id, text in db.execute("""SELECT c.kind,c.source_message_id,c.text
        FROM group_context_items c JOIN messages m ON m.id=c.source_message_id AND m.conversation_id=c.group_id
        WHERE c.group_id=? AND c.status='active' AND m.sequence BETWEEN ? AND ?""", (group_id, start, end)):
        confirmed.setdefault(message_id, []).append((kind, text))
    events = {}
    for event_id, message_id in db.execute("""SELECT v.id,m.id FROM voting_sessions v
        JOIN messages m ON m.id=json_extract(v.payload,'$.source_message_id') AND m.conversation_id=v.group_id
        WHERE v.group_id=? AND v.status='complete' AND m.sequence BETWEEN ? AND ?""", (group_id, start, end)):
        events.setdefault(message_id, []).append({"kind": "vote_result", "id": f"vote:{event_id}"})
    for request_id, status, message_id in db.execute("""SELECT r.id,json_extract(r.payload,'$.status'),m.id
        FROM voting_permission_requests r JOIN messages m ON m.id=r.source_message_id AND m.conversation_id=r.group_id
        WHERE r.group_id=? AND m.sequence BETWEEN ? AND ?
        AND json_extract(r.payload,'$.status') IN ('approved','denied')""", (group_id, start, end)):
        events.setdefault(message_id, []).append({"kind": "approval", "id": request_id, "status": status})
    for message_id, role, reply_to, raw in db.execute("""SELECT id,role,reply_to,payload FROM messages
        WHERE conversation_id=? AND sequence BETWEEN ? AND ? AND role IN ('user','bot') ORDER BY sequence""",
        (group_id, start, end)):
        text = json.loads(raw)["text"]
        for event in events.get(message_id, []):
            yield {**event, "confirmed": True, "source": pointer(message_id, text, 0, min(160, len(text)))}
        for kind, quote in confirmed.get(message_id, []):
            position = text.find(quote)
            if position >= 0:
                yield {"kind": kind, "confirmed": True, "text": quote,
                       "source": pointer(message_id, text, position, position + len(quote))}
        match = MARKERS.search(text)
        if match or (role == "bot" and reply_to):
            left = max(0, match.start() - 24) if match else 0
            right = min(len(text), left + 160)
            yield {"kind": "candidate", "confirmed": False, "text": text[left:right],
                   "source": pointer(message_id, text, left, right)}
