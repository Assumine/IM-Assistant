"""TabBridge operations on the enrolled PC's authorized browser tab."""
import json
import os
import re
import sys
from pathlib import Path
from urllib.parse import urlsplit

from api_fields import ApiError, text_field

BROWSER_ACTIONS = {"browser_snapshot", "browser_click", "browser_fill"}


class BrowserUncertain(ApiError):
    pass


def fields(payload):
    domain = text_field(payload.get("path"), "网页域名", 253).casefold().removesuffix(".")
    if not re.fullmatch(r"[a-z0-9-]+(?:\.[a-z0-9-]+)+", domain):
        raise ApiError("请提供精确的网页域名")
    action = payload["action"]
    target = None if action == "browser_snapshot" else text_field(payload.get("target"), "可见控件名称", 160)
    content = text_field(payload.get("content"), "填写内容", 2000) if action == "browser_fill" else None
    if ((action == "browser_snapshot" and payload.get("target") is not None)
            or (action != "browser_fill" and payload.get("content") is not None)):
        raise ApiError("当前网页操作不接受该参数")
    return domain, target, content


def operate(page, job):
    domain, target, content = fields(job)
    current = urlsplit(page.url)
    if current.scheme not in ("http", "https") or current.hostname != domain:
        raise ApiError("TabBridge 当前标签页与批准的域名不符")
    action = job["action"]
    if action == "browser_snapshot":
        text = page.locator("body").inner_text(timeout=6000)
        return f"{domain}\n{text[:3000]}"
    if action == "browser_click":
        control = page.get_by_role("button", name=target, exact=True).or_(
            page.get_by_role("link", name=target, exact=True))
        control.click(timeout=6000)
        return f"已点击 {domain} 的「{target}」。"
    control = page.get_by_label(target, exact=True)
    if (control.get_attribute("type", timeout=4000) or "").casefold() in ("password", "file", "hidden"):
        raise ApiError("这个字段不允许自动填写")
    control.fill(content, timeout=6000)
    return f"已填写 {domain} 的「{target}」。"


def execute(job, capability):
    if job["action"] != "browser_snapshot" and capability != "write":
        raise ApiError("执行机权限为只读")
    directory = os.getenv("IM_PC_TABBRIDGE_DIR")
    if not directory or not (Path(directory) / "tabbridge.py").is_file():
        raise ApiError("这台 PC 尚未启用 TabBridge")
    # Only the local PC operator can select the installed TabBridge code.
    sys.path.insert(0, str(Path(directory).resolve()))
    try:
        from playwright.sync_api import Error, sync_playwright
        from tabbridge import BrowserConfig, TabBridge
    except ImportError as error:
        raise ApiError("TabBridge 或 Playwright 依赖不可用") from error
    finally:
        sys.path.pop(0)
    config = BrowserConfig.from_env(label="IM-Assistant")
    try:
        with TabBridge(config) as bridge, sync_playwright() as playwright:
            browser = bridge.connect(playwright.chromium)
            try:
                pages = [page for context in browser.contexts for page in context.pages]
                if len(pages) != 1:
                    raise ApiError("TabBridge 没有提供唯一授权标签页")
                with bridge.exclusive():
                    return operate(pages[0], job)
            finally:
                browser.close()
    except (Error, OSError, TimeoutError, RuntimeError, ValueError) as error:
        raise BrowserUncertain("TabBridge 操作未获确认，请核验浏览器状态") from error


if __name__ == "__main__":
    try:
        body = json.loads(sys.stdin.buffer.read(32000))
        outcome = {"status": "completed", "result": execute(body["job"], body["capability"])}
    except BrowserUncertain as error:
        outcome = {"status": "verification_required", "result": str(error)}
    except ApiError as error:
        outcome = {"status": "failed", "result": str(error)}
    print(json.dumps(outcome))
