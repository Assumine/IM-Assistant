"""Optional, advisory review of bounded file operations. No file or conversation text leaves here."""
import json
from concurrent.futures import ThreadPoolExecutor
from threading import BoundedSemaphore

from api_fields import ApiError, now
from models import provider_tag


MAX_REVIEWERS = 3
REVIEW_TIMEOUT = 10
SLOTS = BoundedSemaphore(6)
INSTRUCTIONS = (
    "你审核一次私有文本沙盒操作。只判断此操作与已授予权限是否相符，影响范围是否需要人工确认。"
    "文件仅在该 Bot 的虚拟空间内。read 只允许 list/search/read/status，edit 还允许 create/edit/overwrite/delete。"
    "越权请 deny，权限内的普通查询或小幅编辑可 allow，影响较大或不确定的写入请 review。"
    "你不能改变已有规则、执行操作或请求工具。只输出一条 JSON，"
    '格式为 {"verdict":"allow|review|deny","reason":"routine|scope|impact|uncertain"}，每个字段选择一个值。'
)


def identity(model):
    return model["base_url"].rstrip("/").casefold(), model["model"].casefold()


def eligible(models, bot):
    actor = next((m for m in models if m["id"] == bot.get("model_id") and not m.get("demo")), None)
    return [m for m in models if not m.get("demo") and (not actor or identity(m) != identity(actor))]


def configure(models, bot, ids):
    if (not isinstance(ids, list) or len(ids) > MAX_REVIEWERS or not all(isinstance(key, str) for key in ids)
            or len(set(ids)) != len(ids)):
        raise ApiError(f"请选择最多 {MAX_REVIEWERS} 个不同的审核模型")
    candidates = {m["id"]: m for m in eligible(models, bot)}
    if any(key not in candidates for key in ids) or len({identity(candidates[key]) for key in ids}) != len(ids):
        raise ApiError("审核需要独立的已配置模型，不能选自己或重复的模型")
    return {"sandbox_reviewers": list(ids),
            "sandbox_review_tags": {key: provider_tag(candidates[key]) for key in ids}}


def assigned(bot):
    tags = bot.get("sandbox_review_tags", {})
    return tuple((key, tags.get(key)) for key in bot.get("sandbox_reviewers", []))


def valid(models, bot):
    active = {m["id"]: provider_tag(m) for m in eligible(models, bot)}
    return all(tag and active.get(key) == tag for key, tag in assigned(bot))


def facts(review, args, change):
    # Never extract a literal from the name, search term, revision, prompt, or file contents.
    summary = {"action": args["action"], "access": review.access, "scope": "own_virtual_text",
               "source": review.origin[0] if review.origin else "api",
               "requires_human": review.needs_approval, "version_checked": "revision" in args}
    if "path" in args:
        summary["path_depth"] = args["path"].count("/") + 1
    if change:
        summary.update(before_bytes=len((change.before or "").encode()), after_bytes=len((change.after or "").encode()),
                       cumulative_edit_characters=change.touched)
    return summary


def parse(content):
    if not isinstance(content, str) or len(content) > 256:
        raise ValueError
    def unique(pairs):
        if len(pairs) != len(dict(pairs)):
            raise ValueError
        return dict(pairs)
    value = json.loads(content, object_pairs_hook=unique)
    if (not isinstance(value, dict) or set(value) != {"verdict", "reason"}
            or value["verdict"] not in ("allow", "review", "deny")
            or value["reason"] not in ("routine", "scope", "impact", "uncertain")):
        raise ValueError
    return value


def assess(models, review, args, change):
    prompt = json.dumps(facts(review, args, change), separators=(",", ":"))

    def member(pair):
        key, tag = pair
        if SLOTS.acquire(blocking=False):
            try:
                content = models.review_once(key, tag, [{"role": "system", "content": INSTRUCTIONS},
                                                        {"role": "user", "content": prompt}], timeout=REVIEW_TIMEOUT)
                return {"modelId": key, **parse(content)}
            except Exception:
                pass  # Do not expose provider exceptions or untrusted response text.
            finally:
                SLOTS.release()
        return {"modelId": key, "verdict": "unavailable", "reason": "uncertain"}

    if len(review.reviewers) == 1:
        return [member(review.reviewers[0])]
    with ThreadPoolExecutor(max_workers=MAX_REVIEWERS, thread_name_prefix="sandbox-review") as pool:
        return list(pool.map(member, review.reviewers))


def decision(votes, *, read, mandatory):
    if any(v["verdict"] == "deny" for v in votes):
        return "deny"
    if any(v["verdict"] != "allow" for v in votes):
        return "deny" if read else "review"
    return "review" if mandatory else "allow"


def install(db):
    db.execute("""CREATE TABLE IF NOT EXISTS sandbox_reviews (
        bot_id TEXT NOT NULL, request_id TEXT, action TEXT NOT NULL, outcome TEXT NOT NULL,
        votes TEXT NOT NULL, created_at TEXT NOT NULL)""")
    db.execute("CREATE INDEX IF NOT EXISTS sandbox_review_bot ON sandbox_reviews(bot_id)")
    db.execute("CREATE INDEX IF NOT EXISTS sandbox_review_request ON sandbox_reviews(request_id)")


def record(db, bot_id, request_id, action, outcome, votes):
    if not votes:
        return
    db.execute("INSERT INTO sandbox_reviews VALUES (?,?,?,?,?,?)",
               (bot_id, request_id, action, outcome, json.dumps(votes), now()))
    db.execute("""DELETE FROM sandbox_reviews WHERE rowid IN (
        SELECT rowid FROM sandbox_reviews WHERE bot_id=? AND (request_id IS NULL OR request_id NOT IN
        (SELECT id FROM sandbox_requests WHERE status='pending_approval')) ORDER BY rowid DESC LIMIT -1 OFFSET 40)""",
               (bot_id,))


def recent(db, bot_id):
    return [{"action": action, "outcome": outcome, "votes": json.loads(votes), "at": stamp, "path": path}
            for action, outcome, votes, stamp, path in db.execute("""SELECT v.action,v.outcome,v.votes,v.created_at,r.path
            FROM sandbox_reviews v LEFT JOIN sandbox_requests r ON r.id=v.request_id AND r.bot_id=v.bot_id
            WHERE v.bot_id=? ORDER BY v.rowid DESC LIMIT 6""", (bot_id,))]


def for_request(db, key):
    row = db.execute("SELECT votes FROM sandbox_reviews WHERE request_id=? ORDER BY rowid DESC LIMIT 1",
                     (key,)).fetchone()
    return json.loads(row[0]) if row else []
