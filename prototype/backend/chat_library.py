"""Codync Library cards backed by the chat log and immutable shared-file snapshots."""
import base64
import json
from datetime import datetime
from hashlib import sha256
from time import time_ns
from uuid import uuid4

from api_fields import ApiError, now, text_field
from bot_memory import tool

TOOLS = [
    tool("list_artifacts", "查看本人在当前会话发布的 HTML 作品。", {}),
    tool("publish_artifact", "发布独立 HTML 作品，传 title 和 html 正文或自己的沙盒文件 path。"
         "更新已有作品时传 artifact 编号。不得包含密钥或外部依赖。",
         {"title": "string", "html": "string", "path": "string", "artifact": "string"}),
    tool("send_file", "向本会话发送文本文件。传沙盒文件 path，或文件名 name 和正文 content。",
         {"path": "string", "name": "string", "content": "string"}),
]
NAMES = {t["function"]["name"] for t in TOOLS}


def install(db):
    db.execute("""CREATE TABLE IF NOT EXISTS library_blobs(
        id TEXT PRIMARY KEY, conversation TEXT NOT NULL, author TEXT NOT NULL, kind TEXT NOT NULL,
        entry TEXT NOT NULL, metadata TEXT NOT NULL, content BLOB NOT NULL)""")
    db.execute("CREATE INDEX IF NOT EXISTS library_chat ON library_blobs(conversation,kind)")
    db.execute("""CREATE TRIGGER IF NOT EXISTS library_cleanup AFTER DELETE ON messages
                  BEGIN DELETE FROM library_blobs WHERE entry=OLD.id; END""")


def channel(conversation):
    if conversation["kind"] == "group":
        return "group:" + conversation["id"]
    return "direct:" + conversation["bot_id"]


def artifacts(db, chat, author=None):
    return [json.loads(raw) for owner, raw in db.execute(
        "SELECT author,metadata FROM library_blobs WHERE conversation=? AND kind='artifact'", (chat,))
        if author is None or owner == author]


def listing(db, chat):
    items = [{"kind": "artifact", "at": meta["updatedAt"], "artifact": meta} for meta in artifacts(db, chat)]
    rows = db.execute("""SELECT payload FROM messages WHERE conversation_id=?
                         AND (json_array_length(payload,'$.attachments')>0 OR json_array_length(payload,'$.files')>0)
                         ORDER BY sequence DESC LIMIT 500""", (chat,))
    for raw, in rows:
        message = json.loads(raw)
        at = int(datetime.fromisoformat(message["created_at"]).timestamp() * 1000)
        for field, kind in (("attachments", "attachment"), ("files", "file")):
            for file in message.get(field, []):
                items.append({"kind": kind, "at": at, "entryId": message["id"], "file": file})
    return {"items": sorted(items, key=lambda row: -row["at"])}


def read(db, method, args, chat=None):
    is_file = method == "readFile"
    key = text_field(args.get("fileId" if is_file else "artifactId"), "资料编号", 150)
    offset = args.get("offset", 0)
    if type(offset) is not int or offset < 0:
        raise ApiError("读取位置无效")
    column, scope, kind = ("entry", text_field(args.get("entryId"), "消息", 150), "file") if is_file else (
        "conversation", chat, "artifact")
    row = db.execute(f"""SELECT metadata,entry FROM library_blobs
                         WHERE id=? AND kind=? AND {column}=?""", (key, kind, scope)).fetchone()
    if not row:
        raise ApiError("此会话没有该资料", 404)
    meta, entry = json.loads(row[0]), row[1]
    if method == "renameArtifact":
        meta["title"] = text_field(args.get("title"), "作品名称", 200)
        meta["updatedAt"] = max(meta["updatedAt"] + 1, time_ns() // 1_000_000)
        db.execute("UPDATE library_blobs SET metadata=? WHERE id=?", (json.dumps(meta), key))
        db.execute("""UPDATE messages SET payload=json_set(payload,'$.artifact.title',?,
                      '$.artifact.updatedAt',?,'$.text',?) WHERE id=?""",
                   (meta["title"], meta["updatedAt"], "Artifact: " + meta["title"], entry))
        return {"artifact": meta}
    if offset > meta["size"]:
        raise ApiError("读取位置超出范围")
    chunk = db.execute("SELECT substr(content,?,?) FROM library_blobs WHERE id=?",
                       (offset + 1, 384 * 1024, key)).fetchone()[0]
    return {"data": base64.b64encode(chunk or b"").decode(), "size": meta["size"],
            **({} if is_file else {"artifact": meta})}


def publish(ws, db, bot_id, conversation, reply, method, args, text):
    chat = conversation["id"]
    is_artifact = method == "publish_artifact"
    entry = uuid4().hex
    key = uuid4().hex
    stamp = time_ns() // 1_000_000
    data = text.encode()
    if not data or len(data) > 5 * 1024 * 1024:
        raise ApiError("资料必须非空且不能超过 5 MiB")
    previous = {}
    if is_artifact and "artifact" in args:
        key = text_field(args["artifact"], "作品编号", 150)
        row = db.execute("""SELECT metadata FROM library_blobs WHERE id=? AND kind='artifact'
                            AND conversation=? AND author=?""", (key, chat, bot_id)).fetchone()
        if not row:
            raise ApiError("只能更新本人在此会话发布的作品", 403)
        previous = json.loads(row[0])
        stamp = max(stamp, previous["updatedAt"] + 1)
    meta = {"id": key, "size": len(data), "sha256": sha256(data).hexdigest()}
    msg = {"id": entry, "conversation_id": chat, "role": "bot", "bot_id": bot_id, "reply_to": reply,
           "reply_visible": False, "created_at": now()}
    if is_artifact:
        title = text_field(args.get("title", previous.get("title")), "作品名称", 200)
        meta.update(title=title, createdAt=previous.get("createdAt", stamp), updatedAt=stamp,
                    botId=channel(conversation), entryId=entry)
        msg.update(text="Artifact: " + title, artifact={"id": key, "title": title, "updatedAt": stamp})
    else:
        name = args.get("name") or str(args.get("path", "")).split("/")[-1]
        meta["name"] = ws.upload_filename(name)
        msg.update(text="", files=[meta])
    ws.store_message(db, msg)
    kind = "artifact" if is_artifact else "file"
    db.execute("INSERT OR REPLACE INTO library_blobs VALUES (?,?,?,?,?,?,?)",
               (key, chat, bot_id, kind, entry, json.dumps(meta), data))
    return {kind: meta}
