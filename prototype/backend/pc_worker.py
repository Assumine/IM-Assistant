"""Run on an enrolled execution PC with Python 3.11+."""
import argparse
import json
import os
import re
import sqlite3
import subprocess
import sys
from contextlib import contextmanager
from getpass import getpass
from pathlib import Path
from time import sleep
from urllib.error import HTTPError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener
from uuid import uuid4

from api_fields import ApiError
from pc_operations import execute
from pc_browser import BROWSER_ACTIONS


def browser_job(job, capability):
    payload = json.dumps({"job": job, "capability": capability}).encode()
    try:
        result = subprocess.run([sys.executable, str(Path(__file__).with_name("pc_browser.py"))],
                                input=payload, capture_output=True, timeout=25, check=True)
        outcome = json.loads(result.stdout)
        return outcome["status"], outcome["result"]
    except (subprocess.SubprocessError, OSError, ValueError, KeyError, TypeError):
        return "verification_required", "TabBridge 未返回明确结果，请核验浏览器状态。"


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


@contextmanager
def worker_lock(journal):
    with journal.with_suffix(journal.suffix + ".lock").open("a+b") as handle:
        if os.name == "nt":
            import msvcrt
            handle.seek(0)
            msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl
            fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield


class Worker:
    def __init__(self, server, device, secret, root, journal, capability):
        url = urlsplit(server)
        if (url.username or url.password or url.query or url.fragment or url.path.rstrip("/")
                or not url.hostname or (url.scheme != "https"
                and (url.scheme != "http" or url.hostname not in ("127.0.0.1", "::1", "localhost")))):
            raise ValueError("服务端必须使用 HTTPS，本机测试可使用回环 HTTP")
        self.endpoint = f"{server.rstrip('/')}/api/pc/{device}/"
        self.secret = secret
        self.root = root
        self.capability = capability
        self.http = build_opener(NoRedirect())
        self.db = sqlite3.connect(journal)
        self.db.execute("PRAGMA synchronous=FULL")
        self.db.execute("CREATE TABLE IF NOT EXISTS worker (id INTEGER PRIMARY KEY, identity TEXT)")
        self.db.execute("""CREATE TABLE IF NOT EXISTS receipts (
            id TEXT PRIMARY KEY, status TEXT NOT NULL, result TEXT
        )""")
        self.db.execute("INSERT OR IGNORE INTO worker VALUES (1, ?)", (uuid4().hex,))
        self.db.commit()
        self.identity = self.db.execute("SELECT identity FROM worker").fetchone()[0]

    def rpc(self, action, **payload):
        request = Request(self.endpoint + action, data=json.dumps({**payload, "worker": self.identity}).encode(),
                          headers={"Authorization": "Bearer " + self.secret, "Content-Type": "application/json"})
        with self.http.open(request, timeout=8) as response:
            return json.loads(response.read(100_000))

    def tick(self):
        response = self.rpc("poll")
        job = response["job"]
        if not job:
            return False
        task_id = job["id"]
        previous = self.db.execute("SELECT status, result FROM receipts WHERE id=?", (task_id,)).fetchone()
        if previous:
            status, result = previous
            if status == "working":
                status, result = "verification_required", "上次执行中断，暂无可确认的回执。请到执行机核验。"
                self.save(task_id, status, result)
        else:
            if not self.rpc("start", id=task_id)["start"]:
                return True
            self.save(task_id, "working", None)
            capability = "write" if self.capability == response["capability"] == "write" else "read"
            try:
                if job["action"] in BROWSER_ACTIONS:
                    status, result = browser_job(job, capability)
                else:
                    result = execute(self.root, job, capability)
                    status = "completed"
            except (ApiError, OSError, UnicodeError) as error:
                status = "failed"
                if isinstance(error, ApiError):
                    result = str(error)
                elif isinstance(error, FileExistsError):
                    result = "同名文件已存在。"
                elif isinstance(error, FileNotFoundError):
                    result = "文件或 Bot 工作目录不存在。"
                else:
                    result = "本机文件操作失败，请检查文件状态和访问权限。"
                    if job["action"] == "draft":
                        status = "verification_required"
                self.save(task_id, status, result)
            else:
                self.save(task_id, status, result)
        self.rpc("finish", id=task_id, status=status, result=result)
        return True

    def save(self, task_id, status, result):
        with self.db:
            self.db.execute("INSERT OR REPLACE INTO receipts VALUES (?, ?, ?)", (task_id, status, result))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--server", required=True)
    parser.add_argument("--device", required=True)
    parser.add_argument("--root", type=Path, required=True)
    parser.add_argument("--journal", type=Path, required=True)
    parser.add_argument("--capability", choices=("read", "write"), default="read")
    parser.add_argument("--prompt-token", action="store_true", help="缺少环境变量时在终端隐藏输入令牌")
    parser.add_argument("--tabbridge-dir", type=Path, help="本机 TabBridge 安装目录")
    args = parser.parse_args()
    secret = os.getenv("IM_PC_DEVICE_TOKEN")
    if not secret and args.prompt_token and sys.stdin.isatty():
        secret = getpass("设备令牌：")
    if not secret:
        parser.error("请在执行端设置 IM_PC_DEVICE_TOKEN")
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", args.device):
        parser.error("设备 ID 无效")
    root = args.root.resolve(strict=True)
    journal = args.journal.resolve()
    if journal.is_relative_to(root):
        parser.error("本机任务日志必须放在 Bot 工作区外")
    if args.tabbridge_dir:
        directory = args.tabbridge_dir.resolve()
        if not (directory / "tabbridge.py").is_file():
            parser.error("指定目录没有 TabBridge 的 tabbridge.py")
        os.environ["IM_PC_TABBRIDGE_DIR"] = str(directory)
    with worker_lock(journal):
        worker = Worker(args.server, args.device, secret, root, journal, args.capability)
        delay = 5
        while True:
            try:
                delay = 0.2 if worker.tick() else 5
            except (OSError, ValueError) as error:
                if isinstance(error, HTTPError) and error.code == 401:
                    parser.error("服务器拒绝设备凭据，请核对配对配置")
                print(f"执行端连接暂不可用（{type(error).__name__}）", file=sys.stderr)
                delay = min(30, max(5, delay * 2))
            sleep(delay)


if __name__ == "__main__":
    main()

