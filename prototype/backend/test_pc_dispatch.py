import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from api_fields import ApiError
from models import Models
from pc_worker import Worker
from security import BasicAuth, credential_digest
from server import LocalServer
from state import Workspace
from test_prototype import running


class PCDispatchTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.token = "fixture-worker-key"
        self.environ = patch.dict(os.environ, {"TEST_IM_PC_TOKEN": self.token})
        self.environ.start()
        self.addCleanup(self.environ.stop)
        (self.root / "pc-devices.json").write_text(json.dumps({
            "work": {"name": "PC", "capability": "write", "tokenEnv": "TEST_IM_PC_TOKEN"}
        }))
        self.models = Models(self.root / "models.json", include_demo_models=True)
        self.workspace = Workspace(self.root / "workspace.db", self.models)
        model = self.models.public()[0]["id"]
        self.bot = self.workspace.create_bot({"name": "Planner", "model_id": model, "device_id": "work"})
        self.folder = self.root / "files" / self.bot["id"]
        self.folder.mkdir(parents=True)
        self.chat = self.workspace.direct(self.bot["id"])["id"]

    def create(self, path="result.md", action="draft", content="结果"):
        return self.workspace.create_task({"execution": "pc", "conversation_id": self.chat,
                                           "bot_id": self.bot["id"], "action": action,
                                           "path": path, "content": content})

    def test_group_approval_and_lost_receipt(self):
        group = self.workspace.create_group({"name": "研究"})
        self.workspace.invite(group["id"], {"bot_id": self.bot["id"]})
        conversation = self.workspace.snapshot()["conversations"][-1]
        self.assertEqual(conversation["group_id"], group["id"])

        def model(bot, history, tools, call, **kwargs):
            self.assertIn("pc_task_create", {tool["function"]["name"] for tool in tools})
            args = {"action": "draft", "path": "result.md", "content": "结果"}
            first = call("pc_task_create", args)
            self.assertEqual(first["id"], call("pc_task_create", args)["id"])
            return "已申请审批"

        self.models.respond_with_tools = model
        self.workspace.send(conversation["id"], {"text": "@Planner 在 PC 新建草稿",
                                                   "bot_ids": [self.bot["id"]], "invoke_bots": True})
        tasks = self.workspace.snapshot(compact=True)["tasks"]
        self.assertEqual(len(tasks), 1)
        task = tasks[0]
        self.assertNotIn("content", task)
        self.assertEqual(task["status"], "pending_approval")
        auth = BasicAuth(credential_digest("owner", "fixture-password"))
        server = LocalServer(0, self.workspace, self.root, basic_auth=auth)
        with running(server):
            base = f"http://127.0.0.1:{server.server_port}"
            with self.assertRaises(HTTPError) as err:
                urlopen(Request(base + "/api/pc/work/poll", data=b"{}",
                                headers={"Content-Type": "application/json"}), timeout=2)
            self.assertEqual(err.exception.code, 401)
            worker = Worker(base, "work", self.token, self.folder.parent, self.root / "worker.db", "write")
            self.addCleanup(worker.db.close)
            self.assertFalse(worker.tick())
            self.assertFalse((self.folder / "result.md").exists())
            self.workspace.decide(task["id"], {"approved": True})
            original = worker.rpc

            def drop_receipt(action, **payload):
                if action == "finish":
                    raise ConnectionResetError()
                return original(action, **payload)

            with patch.object(worker, "rpc", side_effect=drop_receipt):
                with self.assertRaises(ConnectionResetError):
                    worker.tick()
            self.assertEqual((self.folder / "result.md").read_text(encoding="utf-8"), "结果")
            self.assertEqual(self.workspace.pc.get(task["id"])["status"], "working")
            worker.db.close()
            restarted = Worker(base, "work", self.token, self.folder.parent, self.root / "worker.db", "write")
            self.addCleanup(restarted.db.close)
            self.assertTrue(restarted.tick())
            self.assertFalse(restarted.tick())
            restarted.rpc("finish", id=task["id"], status="completed", result="重复回执")
        state = self.workspace.snapshot()
        self.assertEqual(state["tasks"][0]["status"], "completed")
        notices = [msg for msg in state["messages"] if "PC 任务完成" in msg["text"]]
        self.assertEqual([msg["conversation_id"] for msg in notices], [conversation["id"]])

    def test_read_only_stop_and_interrupted_start(self):
        worker_id = "c" * 32
        self.workspace.update_bot(self.bot["id"], {"approval_mode": "auto"})
        policy = self.root / "pc-devices.json"
        policy.write_text(json.dumps({"work": {"name": "PC", "capability": "read", "tokenEnv": "TEST_IM_PC_TOKEN"}}))
        with self.assertRaises(ApiError):
            self.create()
        with self.assertRaises(ApiError):
            self.create("../secret.txt", "inspect", None)
        task = self.create("note.txt", "inspect", None)
        self.assertEqual(task["status"], "waiting_device")
        dispatch = self.workspace.pc
        self.assertEqual(dispatch.poll("work", worker_id)["job"]["id"], task["id"])
        self.assertEqual(dispatch.stop(task["id"])["status"], "stopped")
        self.assertEqual(dispatch.exchange("work", "start", {"id": task["id"], "worker": worker_id}), {"start": False})
        task = self.create("second.txt", "inspect", None)
        server = LocalServer(0, self.workspace, self.root)
        with running(server):
            base = f"http://127.0.0.1:{server.server_port}"
            worker = Worker(base, "work", self.token, self.folder.parent, self.root / "worker.db", "read")
            self.addCleanup(worker.db.close)
            self.assertEqual(worker.rpc("poll")["job"]["id"], task["id"])
            self.assertEqual(worker.rpc("start", id=task["id"]), {"start": True})
            worker.save(task["id"], "working", None)
            self.assertTrue(worker.tick())
        self.assertEqual(dispatch.get(task["id"])["status"], "verification_required")

    def test_tabbridge_domain_and_approval(self):
        policy = self.root / "pc-devices.json"
        policy.write_text(json.dumps({"work": {"name": "PC", "capability": "write",
                                               "tokenEnv": "TEST_IM_PC_TOKEN",
                                               "browserDomains": ["example.com"]}}))
        self.workspace.update_bot(self.bot["id"], {"approval_mode": "full"})
        payload = {"execution": "pc", "conversation_id": self.chat, "bot_id": self.bot["id"],
                   "action": "browser_click", "path": "example.com", "target": "Continue"}
        with self.assertRaisesRegex(ApiError, "域名"):
            self.workspace.create_task({**payload, "path": "other.example"})
        task = self.workspace.create_task(payload)
        self.assertEqual(task["status"], "pending_approval")
        worker = "c" * 32
        self.assertIsNone(self.workspace.pc.poll("work", worker)["job"])
        self.workspace.decide(task["id"], {"approved": True})
        job = self.workspace.pc.poll("work", worker)["job"]
        self.assertEqual((job["action"], job["path"], job["target"]), ("browser_click", "example.com", "Continue"))
        config = json.loads(policy.read_text())
        config["work"]["browserDomains"] = []
        policy.write_text(json.dumps(config))
        self.assertEqual(self.workspace.pc.exchange("work", "start", {"worker": worker, "id": task["id"]}),
                         {"start": False})

