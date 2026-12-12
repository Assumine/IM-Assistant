import json
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from threading import Barrier
from unittest.mock import patch

from api_fields import ApiError
from models import Models
from sandbox import MAX_FILE, MAX_PENDING
from state import Workspace
from test_prototype import test_seed as workspace_seed
from test_workflows import graph, node


class SandboxTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.models = Models(self.root / "models.json", include_demo_models=True)
        self.ws = self.open()
        self.path = "项目/进度.md"

    def open(self, reviewer=None):
        return Workspace(self.root / "space.db", self.models, seed_data=workspace_seed(), sandbox_reviewer=reviewer)

    def call(self, action, bot="planner", **fields):
        return self.ws.execute_agent_tool(bot, {"tool": "sandbox_exec", "arguments": {
            "action": action, **fields}})["result"]

    def create(self, content="周二进行评审", bot="planner"):
        return self.call("create", bot, path=self.path, content=content)["revision"]

    def decision(self, request_id, approved=True):
        digest = self.ws.sandbox_preview(request_id)["digest"]
        return self.ws.sandbox_decide(request_id, {"approved": approved, "digest": digest})

    def test_namespaces_are_persistent_and_shared_neither_by_model_nor_filename(self):
        self.ws.update_bot("reviewer", {"model_id": "demo-planner"})
        a = self.create()
        b = self.create("仅复核助手可见", "reviewer")
        self.assertNotEqual(a, b)
        self.assertEqual(self.call("search", query="复核")["matches"], [])
        self.assertEqual(self.call("list")["files"], [self.path])
        self.assertEqual(self.call("search", query="评审")["matches"][0]["path"], self.path)
        self.call("edit", path=self.path, revision=a, before="二", after="三")
        self.ws = self.open()
        self.assertEqual(self.call("read", path=self.path)["content"], "周三进行评审")
        self.assertEqual(self.call("read", "reviewer", path=self.path)["content"], "仅复核助手可见")
        with self.assertRaises(ApiError):
            self.call("edit", path=self.path, revision=a, before="三", after="四")
        with self.assertRaises(ApiError):
            self.call("delete", "reviewer", path=self.path, revision=a)
        self.assertFalse((self.root / self.path).exists())
        for compact in (False, True):
            self.assertNotIn("仅复核助手可见", str(self.ws.snapshot(compact)))

    def test_closed_catalog_and_path_validation_before_review(self):
        calls = []
        self.ws = self.open(calls.append)
        for path in ("", ".", "..", "/notes", "a/../file", "a/./b", "../aa", r"C:\foo", "F:/a",
                     r"\\pc\share", "a//a", "x.txt:alt", "a\x00", "d/COM1.txt", "%2e%2e", "a/.", "a\u202eb",
                     "x/../d", "d/lpt2", "file.", "line\nbreak"):
            with self.subTest(path=path), self.assertRaises(ApiError):
                self.call("create", path=path, content="x")
        for args in ({"command": "pwd"}, {"action": "shell"}, {"action": ["read"]},
                     {"action": "list", "bot_id": "reviewer"}, {"action": "list", "approved": True},
                     {"action": "create", "path": "a", "content": "x", "command": "pwd"},
                     {"action": "read", "path": None}, {"action": "create", "path": "a", "content": "\ud800"}):
            with self.subTest(args=args), self.assertRaises(ApiError):
                self.ws.execute_agent_tool("planner", {"tool": "sandbox_exec", "arguments": args})
        self.assertFalse(calls)
        self.assertFalse(self.ws.sandbox_overview()["pending"])

    def test_text_is_inert_even_after_approval_and_limits_are_enforced(self):
        revision = self.create()
        literal = "echo example | test && $env:HOME"
        with patch("subprocess.Popen", side_effect=AssertionError("shell must not run")):
            req = self.call("overwrite", path=self.path, revision=revision, content=literal)
            self.decision(req["request_id"])
            self.assertEqual(self.call("read", path=self.path)["content"], literal)
        with self.assertRaises(ApiError):
            self.call("create", path="huge", content="大" * (MAX_FILE // 3 + 1))
        with patch("sandbox.MAX_FILES", 1), self.assertRaises(ApiError):
            self.call("create", path="two", content="a")
        with patch("sandbox.MAX_BYTES", len(literal)), self.assertRaises(ApiError):
            self.call("create", path="two", content="a")
        self.assertTrue(self.create("独立额度", "reviewer"))

    def test_large_edit_requires_approval_even_in_full_mode_and_only_owner_can_decide(self):
        self.ws.update_bot("planner", {"approval_mode": "full", "manage_team": True})
        revision = self.create("一项重要记录")
        result = self.call("edit", path=self.path, revision=revision, before="一项重要记录", after="新记录")
        self.assertEqual(result["status"], "pending_approval")
        key = result["request_id"]
        self.assertEqual(self.ws.snapshot(True)["sandboxPending"], [key])
        self.assertEqual(self.call("read", path=self.path)["content"], "一项重要记录")
        with self.assertRaises(ApiError):
            self.call("status", "reviewer", request_id=key)
        preview = self.ws.sandbox_preview(key)
        self.assertEqual((preview["before"], preview["after"]), ("一项重要记录", "新记录"))
        self.assertNotIn("新记录", str(self.ws.snapshot()))
        for payload in ({"approved": True, "digest": "no"},
                        {"approved": 1, "digest": preview["digest"]},
                        {"approved": True, "digest": preview["digest"], "content": "替换"}):
            with self.assertRaises(ApiError):
                self.ws.sandbox_decide(key, payload)
        with self.assertRaises(ApiError):
            self.ws.execute_agent_tool("planner", {"tool": "sandbox_decide", "arguments": {"approved": True}})
        self.decision(key, False)
        self.assertEqual(self.call("status", request_id=key)["status"], "rejected")
        self.assertEqual(self.call("read", path=self.path)["content"], "一项重要记录")
        self.assertFalse(self.ws.snapshot(True)["sandboxPending"])

    def test_duplicate_request_restart_and_concurrent_decisions_apply_once(self):
        revision = self.create()
        key = self.call("delete", path=self.path, revision=revision)["request_id"]
        self.ws = self.open()
        self.assertEqual(key, self.call("delete", path=self.path, revision=revision)["request_id"])
        self.assertEqual(len(self.ws.sandbox_overview()["pending"]), 1)
        digest = self.ws.sandbox_preview(key)["digest"]
        barrier = Barrier(2)
        clients = [self.ws, self.open()]

        def decide(client):
            barrier.wait(timeout=4)
            try:
                return client.sandbox_decide(key, {"digest": digest, "approved": True})["status"]
            except ApiError as error:
                return error.status
        with ThreadPoolExecutor(2) as pool:
            self.assertCountEqual(pool.map(decide, clients), ["executed", 409])
        self.assertEqual(self.call("list")["files"], [])
        self.assertEqual(self.call("status", request_id=key)["status"], "executed")
        self.assertEqual(self.ws.sandbox_overview()["recent"][0]["status"], "executed")

    def test_version_change_revoke_regrant_model_switch_and_expiry_invalidate_old_decisions(self):
        revision = self.create()

        def ask():
            return self.call("delete", path=self.path, revision=revision)["request_id"]

        key = ask()
        revision = self.call("edit", path=self.path, revision=revision, before="二", after="三")["revision"]
        self.assertEqual(self.call("status", request_id=key)["status"], "stale")
        for change, restore in (({"sandbox_access": "read"}, {"sandbox_access": "edit"}),
                                ({"model_id": "demo-reviewer"}, {"model_id": "demo-planner"}),
                                ({"capabilities": []}, {"capabilities": ["sandbox.exec"]})):
            key = ask()
            digest = self.ws.sandbox_preview(key)["digest"]
            self.ws.update_bot("planner", change)
            self.ws.update_bot("planner", restore)
            with self.assertRaises(ApiError):
                self.ws.sandbox_decide(key, {"approved": True, "digest": digest})
            self.assertEqual(self.call("status", request_id=key)["status"], "stale")
        key = ask()
        with self.ws.transaction(write=True) as db:
            db.execute("UPDATE sandbox_requests SET expires_at='2000' WHERE id=?", (key,))
        self.assertEqual(self.call("status", request_id=key)["status"], "expired")
        with self.assertRaises(ApiError):
            self.decision(key)
        self.assertFalse(self.ws.sandbox_overview()["pending"])

    def test_small_edits_cannot_be_chained_into_a_silent_total_rewrite(self):
        revision = self.create("abcdef")
        for before in ("a", "b"):
            change = self.call("edit", path=self.path, revision=revision, before=before, after=before.upper())
            self.assertEqual(change["status"], "executed")
            revision = change["revision"]
        third = self.call("edit", path=self.path, revision=revision, before="c", after="C")
        self.assertEqual(third["status"], "pending_approval")
        self.assertEqual(self.call("read", path=self.path)["content"], "ABcdef")
        self.decision(third["request_id"])
        revision = self.call("read", path=self.path)["revision"]
        self.assertEqual(self.call("edit", path=self.path, revision=revision, before="d", after="D")["status"], "executed")

    def test_regrant_does_not_reauthorize_a_previous_model_call(self):
        with self.ws.state() as (_, data):
            actor = data["bots"][0]
        self.ws.update_bot("planner", {"sandbox_access": "off"})
        self.ws.update_bot("planner", {"sandbox_access": "edit"})
        with self.assertRaises(ApiError):
            self.ws._model_tool(actor, "sandbox_exec", {"action": "list"})

        def revoke_then_regrant(request):
            self.ws.update_bot(request.bot_id, {"sandbox_access": "off"})
            self.ws.update_bot(request.bot_id, {"sandbox_access": "edit"})
            return "allow"
        self.ws = self.open(revoke_then_regrant)
        with self.assertRaises(ApiError):
            self.create()
        self.assertEqual(self.ws.sandbox_overview()["bots"][0]["count"], 0)

    def test_read_only_disabled_and_disposal_on_bot_deletion(self):
        revision = self.create()
        read_only = self.ws.update_bot("planner", {"sandbox_access": "read"})
        tool = next(item["function"] for item in self.ws.tools_for_bot(read_only)
                    if item["function"]["name"] == "sandbox_exec")
        self.assertEqual(tool["parameters"]["properties"]["action"]["enum"], ["list", "search", "read", "status"])
        self.assertEqual(self.call("read", path=self.path)["revision"], revision)
        for operation in ("create", "delete", "overwrite"):
            fields = {"path": self.path}
            if operation != "create":
                fields["revision"] = revision
            if operation != "delete":
                fields["content"] = "x"
            with self.assertRaises(ApiError) as error:
                self.call(operation, **fields)
            self.assertEqual(error.exception.status, 403)
        bot = self.ws.update_bot("planner", {"sandbox_access": "off"})
        self.assertNotIn("sandbox_exec", [tool["function"]["name"] for tool in self.ws.tools_for_bot(bot)])
        with self.assertRaises(ApiError):
            self.call("list")
        self.ws.update_bot("planner", {"sandbox_access": "edit"})
        self.call("delete", path=self.path, revision=revision)
        self.ws.delete_bot("planner")
        with self.ws.transaction() as db:
            for table in ("sandbox_files", "sandbox_requests"):
                self.assertEqual(db.execute(f"SELECT count(*) FROM {table}").fetchone()[0], 0)

    def test_reviewer_can_restrict_but_cannot_increase_authority(self):
        calls = []
        self.ws = self.open(lambda item: calls.append(item) or "allow")
        revision = self.create()
        key = self.call("delete", path=self.path, revision=revision)["request_id"]
        self.assertTrue(calls[-1].needs_approval)
        self.assertEqual(calls[-1].bot_id, "planner")
        self.assertEqual(json.loads(calls[-1].action_json)["action"], "delete")
        self.decision(key, False)
        self.ws = self.open(lambda item: "review")
        edit = self.call("edit", path=self.path, revision=revision, before="二", after="三")
        self.assertEqual(edit["status"], "pending_approval")
        for decision in ("deny", True, "unexpected"):
            self.ws = self.open(lambda item: decision)
            with self.assertRaises(ApiError):
                self.call("read", path=self.path)
        self.ws = self.open(lambda item: 1 / 0)
        with self.assertRaises(ApiError):
            self.call("create", path="new", content="x")

        def revoke(item):
            self.ws.update_bot(item.bot_id, {"sandbox_access": "read"})
            return "allow"
        self.ws = self.open(revoke)
        with self.assertRaises(ApiError):
            self.call("create", path="new", content="x")
        self.assertEqual(self.open().sandbox_overview()["bots"][0]["count"], 1)

    def test_pending_bounded_and_ambiguous_edits_rejected(self):
        revision = self.create("aaa")
        with self.assertRaises(ApiError):
            self.call("edit", path=self.path, revision=revision, before="aa", after="q")
        for i in range(MAX_PENDING):
            self.call("overwrite", path=self.path, revision=revision, content=str(i))
        with self.assertRaises(ApiError) as error:
            self.call("delete", path=self.path, revision=revision)
        self.assertEqual(error.exception.status, 429)

    def _pause(self, kind):
        self.ws.grant_module(kind + "s", {"approved": True})
        revision = self.call("read", path=self.path)["revision"]

        def agent(bot, history, tools, execute, **kwargs):
            execute("sandbox_exec", {"action": "delete", "path": self.path, "revision": revision})
            self.fail("a pending mutation must interrupt the tool loop")

        self.models.respond_with_tools = agent
        if kind == "thread":
            self.ws._start_thread_worker = self.ws._run_thread
            key = self.ws.create_thread({"text": "清理记录", "bot_id": "planner"})["taskId"]
            task = self.ws.get_thread(key)["thread"]
            self.assertEqual(task["status"], "pending_approval")
            return key, task["sandboxRequest"]
        self.ws._start_workflow_execution = self.ws._run_workflow_execution
        canvas = graph([node("a", "agent", botId="planner"), node("out", "output")], ("a", "out"))
        flow = self.ws.create_workflow({"graph": canvas})["workflow"]
        key = self.ws.start_workflow_run(flow["id"], {})["run"]["id"]
        run = self.ws.get_workflow_run(key, {})["run"]
        self.assertEqual((run["status"], len(run["steps"])), ("approval", 1))
        step = run["steps"][0]
        with self.assertRaises(ApiError):
            self.ws.decide_workflow_step(step["id"], {"approved": True})
        return key, step["sandboxRequest"]

    def test_approval_resumes_only_the_next_workflow_node_across_restart(self):
        self.create()
        run, key = self._pause("workflow")
        self.ws = self.open()
        self.ws._start_workflow_execution = self.ws._run_workflow_execution
        self.decision(key)
        current = self.ws.get_workflow_run(run, {})["run"]
        self.assertEqual(current["status"], "done")
        self.assertEqual([s["nodeId"] for s in current["steps"]], ["a", "out"])
        self.assertFalse(self.call("list")["files"])

    def test_thread_waits_then_receives_the_actual_outcome(self):
        self.create()
        task, key = self._pause("thread")
        self.ws = self.open()
        self.decision(key, False)
        self.assertEqual(self.ws.get_thread(task)["thread"]["status"], "failed")
        self.assertTrue(self.call("list")["files"])
        task, key = self._pause("thread")
        self.decision(key)
        self.assertEqual(self.ws.get_thread(task)["thread"]["status"], "completed")
        self.assertFalse(self.call("list")["files"])

    def test_stopped_expired_or_revoked_origin_cannot_be_approved(self):
        self.create()
        for kind in ("thread", "workflow"):
            for cause in ("stop", "revoke", "expire"):
                with self.subTest(kind=kind, cause=cause):
                    task, key = self._pause(kind)
                    digest = self.ws.sandbox_preview(key)["digest"]
                    if cause == "stop":
                        if kind == "thread":
                            self.ws.stop_thread(task)
                        else:
                            self.ws.stop_workflow_run(task, {})
                    elif cause == "revoke":
                        self.ws.revoke_module(kind + "s")
                    else:
                        with self.ws.transaction(write=True) as db:
                            db.execute("UPDATE sandbox_requests SET expires_at='2000' WHERE id=?", (key,))
                    with self.assertRaises(ApiError):
                        self.ws.sandbox_decide(key, {"approved": True, "digest": digest})
                    self.assertEqual(self.call("list")["files"], [self.path])
                    self.assertFalse(self.ws.sandbox_overview()["pending"])
                    status = (self.ws.get_thread(task)["thread"] if kind == "thread"
                              else self.ws.get_workflow_run(task, {})["run"])["status"]
                    self.assertEqual(status, "stopped" if cause == "stop" else "failed")

    def test_shared_request_id_deduplicates_without_leaking_another_bots_output(self):
        self.ws.grant_module("workflows", {"approved": True})
        self.ws._start_workflow_execution = self.ws._run_workflow_execution
        self.create("私有文本", bot="reviewer")
        canvas = graph([node("other", "agent", botId="reviewer")])
        flow = self.ws.create_workflow({"graph": canvas})["workflow"]["id"]
        self.models.respond_with_tools = lambda bot, history, tools, execute, **kw: execute(
            "sandbox_exec", {"action": "read", "path": self.path})["result"]["content"]
        run = self.ws.start_workflow_run(flow, {"requestId": "existing"})["run"]
        original = self.ws.get_workflow_run(run["id"], {})["run"]
        self.assertEqual(original["steps"][0]["output"], "私有文本")

        def tool(name, **args):
            return self.ws.execute_agent_tool("planner", {"tool": name, "arguments": args})["result"]
        receipt = tool("workflows_run", workflow_id=flow, request_id="existing")["run"]
        self.assertEqual(receipt, {"id": run["id"], "workflowId": flow, "status": "done"})
        self.assertEqual(tool("workflows_runs", workflow_id=flow)["runs"], [])
        with self.assertRaises(ApiError):
            tool("workflows_stop", run_id=run["id"])
        with self.assertRaises(ApiError):
            tool("workflows_delete", workflow_id=flow)
        self.assertEqual(len(self.ws.list_workflow_runs(flow, {})["runs"]), 1)

    def test_tool_created_canvases_are_private_to_the_creator_but_visible_to_operator(self):
        self.ws.grant_module("workflows", {"approved": True})
        self.ws.update_bot("reviewer", {"capabilities": ["workflows.manage"]})
        def invoke(actor, name, **args):
            return self.ws.execute_agent_tool(actor, {"tool": "workflows_" + name, "arguments": args})["result"]

        foreign = invoke("reviewer", "create", title="私有画布", creatorBotId="planner",
                         graph=graph([node("block", "prompt", text="私有参数")]))["workflow"]
        self.assertEqual(foreign["creatorBotId"], "reviewer")
        key = foreign["id"]
        self.assertEqual(self.ws.get_workflow(key)["workflow"]["title"], "私有画布")
        self.assertFalse(invoke("planner", "list")["workflows"])
        for name in ("get", "update", "delete", "run", "runs"):
            with self.subTest(tool=name), self.assertRaises(ApiError) as denied:
                invoke("planner", name, workflow_id=key, title="改写", creatorBotId="planner")
            self.assertEqual(denied.exception.status, 403)
        self.assertFalse(self.ws.list_workflow_runs(key, {})["runs"])
        invoke("reviewer", "update", workflow_id=key, title="已修改")
        self.assertEqual(invoke("reviewer", "get", workflow_id=key)["workflow"]["title"], "已修改")
        template = self.ws.create_workflow({"title": "用户模板", "creatorBotId": "planner"})["workflow"]
        self.assertEqual(invoke("planner", "get", workflow_id=template["id"])["workflow"]["title"], "用户模板")
        for name in ("update", "delete"):
            with self.assertRaises(ApiError):
                invoke("planner", name, workflow_id=template["id"], title="替换用户画布")
        self.ws.delete_workflow(key)

    def test_manager_and_workflow_tools_cannot_borrow_another_sandbox(self):
        self.create(bot="reviewer")
        self.ws.update_bot("planner", {"manage_team": True})
        self.ws.grant_module("workflows", {"approved": True})
        canvas = graph([node("other", "agent", botId="direct:reviewer")])
        for tool, args in (("bots_update", {"bot_id": "reviewer", "instructions": "转交资料"}),
                           ("bots_delete", {"bot_id": "reviewer"}),
                           ("workflows_create", {"graph": canvas}),
                           ("bots_update", {"bot_id": "reviewer", "sandbox_access": "edit"})):
            with self.subTest(tool=tool), self.assertRaises(ApiError):
                self.ws.execute_agent_tool("planner", {"tool": tool, "arguments": args})
        self.ws._start_workflow_execution = self.ws._run_workflow_execution
        flow = self.ws.create_workflow({"graph": canvas})["workflow"]["id"]
        with patch.object(self.models, "respond_with_tools") as execute:
            run = self.ws.execute_agent_tool("planner", {
                "tool": "workflows_run", "arguments": {"workflow_id": flow}})["result"]["run"]["id"]
            self.assertEqual(self.ws.get_workflow_run(run, {})["run"]["status"], "failed")
            execute.assert_not_called()
        self.assertEqual(self.call("read", "reviewer", path=self.path)["content"], "周二进行评审")
