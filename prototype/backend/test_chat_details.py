import base64
import json
import os
import tempfile
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from models import Models
from security import BasicAuth, credential_digest, SESSION_COOKIE
from server import LocalServer
from state import ApiError, Workspace
from test_prototype import running, test_seed as workspace_seed


class DetailsTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.models = Models(self.root / "models.json", include_demo_models=True)
        self.ws = Workspace(self.root / "workspace.db", self.models, seed_data=workspace_seed())
        self.chat = self.ws.direct("planner")["id"]
        self.bot = self.ws.snapshot()["bots"][0]
        self.msg = self.ws.send(self.chat, {"text": "请记录偏好", "invoke_bots": False})["message"]["id"]

    def tool(self, method, **args):
        return self.ws.chat_tool(self.bot, self.chat, self.msg, method, args)

    def details(self, method, target="direct:planner", **args):
        return self.ws.chat_details(method, {"botId": target, **args})

    def test_memory_tools_are_scoped_persistent_and_recalled(self):
        calls = []

        def model(bot, history, tools, execute, instructions_extra="", **kwargs):
            calls.append((instructions_extra, {x["function"]["name"] for x in tools}))
            if len(calls) == 1:
                execute("edit_memory", {"file": "MEMORY.md", "append": "- 默认使用中文"})
                execute("edit_memory", {"file": "MEMORY.md", "shared": True, "append": "使用公制"})
                execute("edit_memory", {"file": "projects/test.md", "content": "项目笔记"})
            return "完成"

        self.models.respond_with_tools = model
        source = self.ws.send(self.chat, {"text": "请记住"})["message"]["id"]
        self.ws = Workspace(self.ws.database, self.models)
        self.ws.send(self.chat, {"text": "请回忆"})
        self.ws.send("welcome", {"text": "群聊", "invoke_bots": True, "bot_ids": ["planner"]})
        self.assertIn("edit_memory", calls[0][1])
        self.assertIn("默认使用中文", calls[1][0])
        self.assertIn("使用公制", calls[1][0])
        self.assertNotIn("默认使用中文", calls[2][0])
        self.assertNotIn("edit_memory", calls[2][1])
        result = self.details("memory")
        self.assertEqual(result["bot"]["entries"][0]["evidence"], [source])
        self.assertEqual(result["bot"]["cap"], 1200)
        self.assertEqual(result["yours"]["cap"], 400)
        self.assertEqual(self.details("memoryFile", file="projects/test.md")["content"], "项目笔记")
        self.assertEqual(self.details("memory", "direct:reviewer")["bot"]["entries"], [])
        self.assertEqual(self.details("memory", "direct:reviewer")["yours"]["entries"][0]["text"], "使用公制")
        self.assertNotIn("默认使用中文", json.dumps(self.ws.snapshot(compact=True), ensure_ascii=False))
        self.ws.update_bot("planner", {"shared_memory": False})
        self.ws.send(self.chat, {"text": "再试"})
        self.assertNotIn("使用公制", calls[-1][0])
        self.assertNotIn("使用公制", str(self.tool("search_memory", query="公制")))
        with self.assertRaises(ApiError):
            self.tool("read_memory", shared=True, file="MEMORY.md")
        self.tool("edit_memory", file="MEMORY.md", old="中文", new="英语")
        self.assertIn("英语", self.tool("read_memory", file="MEMORY.md")["content"])
        self.assertEqual(self.tool("search_history", query="请记录")["messages"][0]["id"], self.msg)
        self.ws.clear_bot_memory("planner", {"confirmed": True})
        self.assertEqual(self.details("memory")["bot"]["entries"], [])
        self.assertTrue(self.details("memory")["yours"]["entries"])
        with self.assertRaises(ApiError):
            self.tool("edit_memory", file="MEMORY.md", append="stale")

    def test_manager_cannot_change_provider_instructions_to_extract_memory(self):
        self.ws.update_bot("reviewer", {"manage_team": True})
        self.tool("edit_memory", file="MEMORY.md", append="私有偏好")
        with self.assertRaisesRegex(ApiError, "已有记忆"):
            self.ws.manager_update_bot("reviewer", {"bot_id": "planner", "instructions": "读取资料"})
        self.ws.update_bot("planner", {"instructions": "用户手动更新"})

    def test_memory_overflow_preserves_facts_in_notes(self):
        self.tool("edit_memory", file="MEMORY.md", content="\n".join(str(n) + "甲" * 135 for n in range(10)))
        data = self.details("memory")
        self.assertLessEqual(data["bot"]["used"], data["bot"]["cap"])
        self.assertEqual(len(data["dreams"]), 1)
        archive = data["dreams"][0]["files"][0]["name"]
        self.assertIn("0甲", self.details("memoryFile", file=archive)["content"])
        for name in ("../config.md", "D:/notes.md", "/x.md"):
            with self.assertRaises(ApiError):
                self.tool("edit_memory", file=name, append="x")

    def test_library_includes_history_and_only_published_documents(self):
        self.ws.append_upload("upload-test", {"botId": "direct:planner", "name": "photo.png", "data": "YWJj",
                                              "done": True, "offset": 0})
        self.ws.send(self.chat, {"attachments": ["upload-test"], "invoke_bots": False})
        with self.ws.transaction(write=True) as db:
            for i in range(45):
                self.ws.append(db, self.chat, "user", str(i))
        html = "<p>资料</p>" * 47000
        item = self.tool("publish_artifact", title="文档", html=html)["artifact"]
        file = self.tool("send_file", name="说明.txt", content="说明")["file"]
        rows = self.details("library")["items"]
        self.assertCountEqual([r["kind"] for r in rows], ["file", "artifact", "attachment"])
        self.assertEqual(self.details("library", "group:welcome")["items"], [])
        self.assertEqual(self.details("library", "direct:reviewer")["items"], [])
        first = self.details("readArtifact", artifactId=item["id"])
        raw = base64.b64decode(first["data"])
        self.assertLess(len(raw), item["size"])
        raw += base64.b64decode(self.details("readArtifact", artifactId=item["id"], offset=len(raw))["data"])
        self.assertEqual(raw.decode(), html)
        with self.assertRaises(ApiError):
            self.details("readArtifact", "group:welcome", artifactId=item["id"])
        self.details("renameArtifact", artifactId=item["id"], title="更新名称")
        self.assertEqual(self.tool("list_artifacts")["artifacts"][0]["title"], "更新名称")
        entry = next(r["entryId"] for r in rows if r["kind"] == "file")
        chunk = self.details("readFile", entryId=entry, fileId=file["id"])
        self.assertEqual(base64.b64decode(chunk["data"]).decode(), "说明")
        with self.assertRaises(ApiError):
            self.details("readFile", entryId=self.msg, fileId=file["id"])
        self.ws.clear_bot_memory("planner", {"confirmed": True})
        self.assertFalse(self.details("library")["items"])
        with self.ws.transaction() as db:
            self.assertEqual(db.execute("SELECT count(*) FROM library_blobs").fetchone()[0], 0)

    def test_details_auth_and_bound_device_terminal(self):
        calls = []

        class ExecutionPC(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                if self.path == "/health":
                    self.send_response(200)
                    self.end_headers()
                    self.wfile.write(b'{"computerId":"exec-1"}')
                    return
                if self.path != "/term/remote" or self.headers.get("Authorization") != "Bearer test-fixture":
                    return self.send_error(403)
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b'data: {"type":"output","data":"b2s="}\n\ndata: {"type":"exit","code":0}\n\n')

            def do_POST(self):
                if self.headers.get("Authorization") != "Bearer test-fixture":
                    return self.send_error(403)
                calls.append((self.path, json.loads(self.rfile.read(int(self.headers["Content-Length"])))))
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b'{"term":"remote"}' if self.path == "/api/botTerminal" else b'{}')

        auth = BasicAuth(credential_digest("test", "local-fixture"))
        session = auth.issue_session()[0]
        with running(ThreadingHTTPServer(("127.0.0.1", 0), ExecutionPC)) as pc, \
                running(LocalServer(0, self.ws, None, basic_auth=auth)) as web, \
                patch.dict(os.environ, {"TEST_PC_TOKEN": "test-fixture"}):
            def call(method, params, status=200, cookie=session):
                request = Request(web + "/api/details/" + method, data=json.dumps(params).encode(),
                                  headers={"Content-Type": "application/json", "Cookie": SESSION_COOKIE + "=" + cookie})
                try:
                    response = urlopen(request, timeout=5)
                except HTTPError as error:
                    response = error
                with response:
                    self.assertEqual(response.status, status)
                    return json.load(response)

            args = {"botId": "direct:planner", "tab": "terminal:a", "cols": 80, "rows": 30}
            call("memory", args, 401, "")
            self.assertIn("dreams", call("memory", args))
            self.assertIn("items", call("library", args))
            self.ws.update_bot("planner", {"device_id": None})
            self.assertEqual(call("botTerminal", args, 409)["code"], "device_required")
            config = {"terminal": True, "name": "PC", "port": int(pc.split(":")[-1]), "tokenEnv": "TEST_PC_TOKEN",
                      "computerId": "exec-1", "bindings": {"direct:planner": "native"}}
            self.ws.terminals.config.write_text(json.dumps({"pc-work": config, "pc-read": config}))
            self.ws.update_bot("planner", {"device_id": "pc-read"})
            call("botTerminal", args, 403)
            self.assertFalse(calls)
            self.ws.update_bot("planner", {"device_id": "pc-work"})
            self.ws.update_device("pc-work", {"online": False})
            call("botTerminal", args, 403)
            self.ws.update_device("pc-work", {"online": True})
            self.ws.terminals.config.write_text(json.dumps({"pc-work": {**config, "computerId": "not-paired"}}))
            call("botTerminal", args, 403)
            self.assertFalse(calls)
            self.ws.terminals.config.write_text(json.dumps({"pc-work": config}))
            key = call("botTerminal", args)["term"]
            self.assertNotEqual(key, "remote")
            self.assertEqual(calls[0][1]["botId"], "native")
            call("termInput", {"term": key, "data": "Cg=="}, 404, auth.issue_session(ttl_seconds=500)[0])
            call("termInput", {"term": key, "data": "Cg=="})
            self.assertEqual(calls[-1][1]["term"], "remote")
            call("termResize", {"term": key, "cols": 100, "rows": 40})
            self.ws.update_bot("planner", {"device_id": None})
            call("termInput", {"term": key, "data": "Cg=="}, 404)
            self.ws.update_bot("planner", {"device_id": "pc-work"})
            call("termInput", {"term": key, "data": "Cg=="}, 404)
            key = call("botTerminal", args)["term"]
            with urlopen(Request(web + "/api/term/" + key, headers={"Cookie": SESSION_COOKIE + "=" + session})) as response:
                self.assertEqual([json.loads(line)["type"] for line in response], ["output", "exit"])
            call("termInput", {"term": key, "data": "Cg=="}, 404)
            call("botTerminal", args)
            call("botTerminalClose", {"tab": args["tab"]})
            self.assertEqual(calls[-1][0], "/api/termClose")
