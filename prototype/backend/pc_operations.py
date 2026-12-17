"""Bounded operations supported by the PC worker."""
import re
import stat

from api_fields import ApiError


ACTIONS = {"inspect", "summarize", "draft"}
LIMIT = 128 * 1024
FILE = re.compile(r"(?!\.)[\w .-]{1,100}\.(?:txt|md|csv|json|log)", re.IGNORECASE)
WINDOWS_RESERVED = {"CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$",
                    *(f"COM{n}" for n in range(10)), *(f"LPT{n}" for n in range(10))}


def operation(payload):
    action, path, content = (payload.get(k) for k in ("action", "path", "content"))
    if not isinstance(action, str) or action not in ACTIONS:
        raise ApiError("仅支持查看文本、提取摘要和新建草稿")
    if (not isinstance(path, str) or not FILE.fullmatch(path) or path != path.strip()
            or path.split(".")[0].rstrip().upper() in WINDOWS_RESERVED):
        raise ApiError("请提供工作区内的单个文本文件名")
    if action == "draft":
        if not isinstance(content, str) or not content.strip() or len(content) > 10000:
            raise ApiError("草稿正文必须为 1–10000 字")
        try:
            content.encode("utf-8")
        except UnicodeEncodeError as error:
            raise ApiError("草稿正文不是有效的 UTF-8 文本") from error
    elif content is not None:
        raise ApiError("读取操作不接受草稿正文")
    return action, path, content


def reparse(info):
    return stat.S_ISLNK(info.st_mode) or bool(
        getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT
    )


def execute(root, job, capability):
    action, path, content = operation(job)
    bot_id = job.get("bot_id")
    if not isinstance(bot_id, str) or not re.fullmatch(r"[a-f0-9]{32}", bot_id):
        raise ApiError("无效的 Bot 工作目录")
    folder = root / bot_id
    info = folder.lstat()
    if reparse(info) or not stat.S_ISDIR(info.st_mode):
        raise ApiError("Bot 工作目录不可用")
    target = folder / path
    if action == "draft":
        if capability != "write":
            raise ApiError("执行机权限为只读")
        # Exclusive creation keeps an existing file unchanged even across retries.
        with target.open("xb") as stream:
            stream.write(content.encode("utf-8"))
        return f"已新建草稿 {path}，共 {len(content)} 字。"
    info = target.lstat()
    if reparse(info) or not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        raise ApiError("只允许读取普通文本文件")
    with target.open("rb") as stream:
        raw = stream.read(LIMIT + 1)
    if len(raw) > LIMIT:
        raise ApiError("文本文件超过 128 KiB")
    text = raw.decode("utf-8-sig")
    summary = f"{path} · {len(raw)} 字节 · {len(text.splitlines())} 行"
    if action == "inspect":
        return summary
    return summary + "\n文本摘录\n" + (text[:2500] if text else "（空文件）")

