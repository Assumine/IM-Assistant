import json
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
from pathlib import Path
from unittest.mock import patch

from api_fields import ApiError
from models import ModelError, Models
from state import Workspace
from test_prototype import test_seed as workspace_seed
from test_workflows import graph, node


def tool(call_id, name="sandbox_exec", **arguments):
    return {"id": call_id, "type": "function", "function": {"name": name, "arguments": json.dumps(arguments)}}


class SandboxFlowTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.models = Models(self.root / "models.json", include_demo_models=True)
        self.models.providers["live"] = {"id": "live", "name": "测试模型", "model": "test",
                                         "base_url": "https://local.invalid", "api_key": "private-test-key"}
        self.calls = []
        self.responses = []
        self.models._complete = self.complete
        self.open()
        self.ws.update_bot("planner", {"model_id": "live"})
        self.revision = self.file("create", path="notes.md", content="before")["revision"]
        self.edit = tool("write", action="overwrite", path="notes.md", revision=self.revision, content="after-secret")

    def open(self):
        self.ws = Workspace(self.root / "test.db", self.models, seed_data=workspace_seed())
        self.ws._start_thread_worker = self.ws._run_thread
        self.ws._start_workflow_execution = self.ws._run_workflow_execution
        self.ws.sandbox_flow.start = self.ws.sandbox_flow.run

    def complete(self, provider, messages, **options):
        self.calls.append((deepcopy(messages), options))
        response = self.responses.pop(0)
        if callable(response):
            return response()
        return response

    def file(self, action, **args):
        return self.ws.execute_agent_tool("planner", {"tool": "sandbox_exec", "arguments": {
            "action": action, **args}})["result"]

    def chat(self, *tools):
        self.responses.append({"tool_calls": list(tools or [self.edit])})
        sent = self.ws.send("welcome", {"text": "更新记录", "invoke_bots": True, "bot_ids": ["planner"]})
        self.assertEqual(len(sent["replies"]), 1)
        self.notice = sent["replies"][0]
        self.source = sent["message"]["id"]
        self.assertEqual(self.notice["reply_to"], self.source)
        self.assertEqual(self.notice["role"], "system")
        return self.notice["sandboxRequest"]

    def replies(self):
        return [item for item in self.ws.snapshot()["messages"] if item["reply_to"] == self.source]

    def decide(self, key, approve=True):
        digest = self.ws.sandbox_preview(key)["digest"]
        return self.ws.sandbox_decide(key, {"approved": approve, "digest": digest})

    def assert_clean(self):
        with self.ws.transaction() as db:
            self.assertFalse(db.execute("SELECT 1 FROM sandbox_turns").fetchone())
        self.assertEqual(self.ws.sandbox_overview()["pending"], [])

    def test_resume_links_original_chat_without_replaying_earlier_calls(self):
        key = self.chat(tool("start", action="create", path="done", content="1"), self.edit,
                        tool("read", action="read", path="notes.md"), tool("no", "threads_create", text="其它任务"))
        self.assertEqual(len(self.calls), 1)
        with self.ws.transaction() as db:
            self.assertNotIn("private-test-key", db.execute("SELECT frame FROM sandbox_turns").fetchone()[0])
        self.assertNotIn("after-secret", str(self.ws.snapshot()))
        self.assertNotIn("after-secret", str(self.ws.sandbox_overview()))
        self.open()
        self.responses.append({"content": "修改和复核均完成"})
        saved = self.file("read", path="done")["revision"]
        with patch.object(self.ws.sandbox, "_apply", wraps=self.ws.sandbox._apply) as apply:
            self.decide(key)
            self.assertEqual(apply.call_count, 1)
        self.assertEqual(self.file("read", path="done")["revision"], saved)
        self.assertEqual(len(self.calls), 2)
        resumed, options = self.calls[-1]
        self.assertEqual([item["function"]["name"] for item in options["tools"]], ["sandbox_exec"])
        self.assertEqual([item["tool_call_id"] for item in resumed[-4:]], ["start", "write", "read", "no"])
        receipt = json.loads(resumed[-3]["content"])["result"]
        self.assertEqual(receipt["request_id"], key)
        self.assertEqual(receipt["revision"], self.file("read", path="notes.md")["revision"])
        self.assertIn("after-secret", resumed[-2]["content"])
        self.assertIn("error", json.loads(resumed[-1]["content"]))
        self.assertEqual(self.ws.list_threads()["threads"], [])
        notice, answer = self.replies()
        self.assertEqual(notice["id"], self.notice["id"])
        self.assertNotIn("sandboxRequest", notice)
        self.assertEqual((answer["bot_id"], answer["text"]), ("planner", "修改和复核均完成"))
        self.assert_clean()

    def test_second_approval_in_same_batch_does_not_reapply_first(self):
        revision = self.file("create", path="two", content="待删")["revision"]
        first = self.chat(self.edit, tool("other", action="delete", path="two", revision=revision))
        self.decide(first)
        second = self.replies()[-1]["sandboxRequest"]
        self.assertNotEqual(first, second)
        self.assertEqual(len(self.calls), 1)
        self.assertEqual(self.file("read", path="two")["revision"], revision)
        once = self.file("read", path="notes.md")["revision"]
        self.responses.append({"content": "两项均完成"})
        self.open()
        self.decide(second)
        self.assertEqual(self.file("read", path="notes.md")["revision"], once)
        self.assertEqual(self.file("list")["files"], ["notes.md"])
        self.assertEqual(self.replies()[-1]["text"], "两项均完成")
        self.assert_clean()

    def test_thread_pauses_again_then_finishes_with_real_answer(self):
        self.ws.grant_module("threads", {"approved": True})
        self.responses.append({"tool_calls": [self.edit]})
        key = self.ws.create_thread({"text": "整理记录", "bot_id": "planner"})["taskId"]
        task = lambda: self.ws.get_thread(key)["thread"]
        first = task()["sandboxRequest"]
        other = self.file("create", path="other", content="1")["revision"]
        self.responses.append({"tool_calls": [tool("next", action="delete", path="other", revision=other)]})
        self.decide(first)
        self.assertEqual(task()["status"], "pending_approval")
        second = task()["sandboxRequest"]
        self.responses.append({"content": "已整理并核对"})
        self.decide(second)
        self.assertEqual(task()["status"], "completed")
        self.assertEqual(task()["threadMessages"][-1]["text"], "已整理并核对")
        self.assertEqual([item["role"] for item in task()["threadMessages"]], ["user", "system", "system", "assistant"])
        self.assert_clean()

    def test_workflow_waits_for_model_output_before_advancing(self):
        self.ws.grant_module("workflows", {"approved": True})
        self.responses.append({"tool_calls": [self.edit]})
        canvas = graph([node("a", "agent", botId="planner"), node("out", "output")], ("a", "out"))
        flow = self.ws.create_workflow({"graph": canvas})["workflow"]
        run_id = self.ws.start_workflow_run(flow["id"], {})["run"]["id"]
        run = lambda: self.ws.get_workflow_run(run_id, {})["run"]
        step = run()["steps"][0]
        key = step["sandboxRequest"]
        self.ws.sandbox_flow.start = lambda _: None
        self.decide(key)
        self.assertEqual((run()["status"], len(run()["steps"])), ("running", 1))
        self.open()
        self.responses.append({"content": "审核后实际输出"})
        self.ws.sandbox_flow.recover()
        self.assertEqual(run()["status"], "done")
        self.assertEqual(run()["steps"][0]["id"], step["id"])
        self.assertEqual(run()["steps"][1]["input"], "审核后实际输出")
        self.ws.sandbox_flow.recover()
        self.assertEqual(len(self.calls), 2)
        self.assert_clean()

    def test_rejected_revoked_expired_and_stopped_do_not_continue(self):
        for action in ["reject", "stop", "expire", "membership", "mode"]:
            with self.subTest(action=action):
                key = self.chat()
                count = len(self.calls)
                if action == "reject":
                    self.decide(key, False)
                elif action == "stop":
                    self.ws.stop_conversation("welcome", {"bot_id": "reviewer"})
                    self.assertTrue(self.ws.sandbox_preview(key))
                    self.ws.stop_conversation("welcome", {"bot_id": "planner"})
                elif action == "expire":
                    with self.ws.transaction(write=True) as db:
                        db.execute("UPDATE sandbox_requests SET expires_at='2000' WHERE id=?", (key,))
                    self.ws.sandbox_flow.recover()
                elif action == "membership":
                    self.ws.update_group("welcome", {"member_ids": ["reviewer"]})
                    self.ws.invite("welcome", {"bot_id": "planner"})
                elif action == "mode":
                    self.ws.update_bot("planner", {"sandbox_access": "read"})
                    self.ws.update_bot("planner", {"sandbox_access": "edit"})
                with self.assertRaises(ApiError):
                    self.decide(key)
                self.assertEqual(len(self.calls), count)
                self.assertEqual(self.file("read", path="notes.md")["revision"], self.revision)
                self.assertNotIn("sandboxRequest", self.replies()[0])
                self.assert_clean()

    def test_memory_clear_invalidates_private_pending_turn_only(self):
        group_request = self.chat()
        direct = self.ws.direct("planner")
        self.responses.append({"tool_calls": [tool("private", action="overwrite",
                                                   path="notes.md", revision=self.revision, content="private edit")]})
        sent = self.ws.send(direct["id"], {"text": "私聊修改", "invoke_bots": True})
        private_request = sent["replies"][0]["sandboxRequest"]
        self.ws.clear_bot_memory("planner", {"confirmed": True})
        with self.assertRaises(ApiError):
            self.decide(private_request)
        self.assertEqual(self.file("read", path="notes.md")["revision"], self.revision)
        self.responses.append({"content": "群内修改完成"})
        self.decide(group_request)
        self.assertEqual(self.replies()[-1]["text"], "群内修改完成")
        self.assert_clean()

    def test_expiry_on_read_is_persistent_and_sync_quiesces(self):
        key = self.chat()
        before = self.ws.snapshot(compact=True)
        with self.ws.transaction(write=True) as db:
            db.execute("UPDATE sandbox_requests SET expires_at='2000' WHERE id=?", (key,))
        changes = self.ws.sync(before["message_revision"], before["state_version"])
        self.assertEqual(changes["state"]["sandboxPending"], [])
        self.assertIn("失效", changes["messages"][0]["text"])
        self.assertNotIn("sandboxRequest", changes["messages"][0])
        after = self.ws.sync(changes["cursor"], changes["state_version"])
        self.assertNotIn("state", after)
        self.assertNotIn("messages", after)
        self.assertEqual(self.file("status", request_id=key)["status"], "expired")
        self.assert_clean()

    def test_claim_once_and_cancel_before_late_result(self):
        key = self.chat()
        self.ws.sandbox_flow.start = lambda _: None
        self.decide(key)

        def late():
            self.ws.stop_conversation("welcome")
            return {"content": "忽略迟到的答复"}

        self.responses.append(late)
        with ThreadPoolExecutor(max_workers=2) as pool:
            list(pool.map(self.ws.sandbox_flow.run, [key, key]))
        self.assertEqual(len(self.calls), 2)
        self.assertEqual(len(self.replies()), 1)
        self.assertIn("后续处理已停止", self.replies()[0]["text"])
        self.assert_clean()

    def test_failure_after_commit_is_never_a_second_mutation(self):
        key = self.chat()

        def timeout():
            raise ModelError("模型请求超时")

        self.responses.append(timeout)
        self.decide(key)
        self.assertIn("模型请求超时", self.replies()[0]["text"])
        self.assertEqual(self.file("status", request_id=key)["status"], "executed")
        self.assertEqual(self.file("read", path="notes.md")["content"], "after-secret")
        self.assert_clean()

    def test_restart_interrupts_claimed_calls_without_replay(self):
        key = self.chat()
        self.ws.sandbox_flow.start = lambda _: None
        self.decide(key)
        with self.ws.transaction(write=True) as db:
            db.execute("UPDATE sandbox_turns SET phase='running'")
        self.open()
        self.ws.sandbox_flow.recover()
        self.assertIn("服务中断", self.replies()[0]["text"])
        self.assertEqual(len(self.calls), 1)
        self.assert_clean()

    def test_configuration_file_change_on_restart_revokes_the_paused_operation(self):
        key = self.chat()
        saved = self.ws.sandbox_preview(key)
        self.models.providers["live"]["base_url"] = "https://replacement.invalid"
        self.open()
        self.ws.sandbox_flow.recover()
        with self.assertRaises(ApiError):
            self.ws.sandbox_decide(key, {"approved": True, "digest": saved["digest"]})
        self.assertEqual(self.file("read", path="notes.md")["revision"], self.revision)
        self.assertEqual(len(self.calls), 1)
        self.assert_clean()

    def test_provider_change_after_commit_does_not_send_context_to_replacement(self):
        key = self.chat()
        self.ws.sandbox_flow.start = lambda _: None
        self.decide(key)
        self.models.providers["live"]["model"] = "replacement"
        self.open()
        self.ws.sandbox_flow.recover()
        self.assertIn("已停止", self.replies()[0]["text"])
        self.assertEqual(self.file("read", path="notes.md")["content"], "after-secret")
        self.assertEqual(len(self.calls), 1)
        self.assert_clean()

    def test_duplicate_tool_call_ids_reject_batch_before_side_effects(self):
        self.responses.append({"tool_calls": [tool("write", action="create", path="extra", content="1"), self.edit]})
        sent = self.ws.send("welcome", {"text": "更新记录", "invoke_bots": True, "bot_ids": ["planner"]})
        self.assertIn("编号缺失或重复", sent["replies"][0]["text"])
        self.assertEqual(self.file("list")["files"], ["notes.md"])
        self.assert_clean()

    def test_launch_failure_reports_an_already_committed_file(self):
        key = self.chat()
        del self.ws.sandbox_flow.start
        with patch("sandbox_flow.Thread.start", side_effect=RuntimeError("no threads")):
            result = self.decide(key)
        self.assertEqual((result["status"], result["continuation"]), ("executed", "failed"))
        self.assertIn("未能启动", self.replies()[0]["text"])
        self.assertEqual(self.file("read", path="notes.md")["content"], "after-secret")
        self.assert_clean()

    def test_bot_cannot_automatically_replay_a_rejected_step(self):
        self.ws.grant_module("workflows", {"approved": True})
        self.responses.append({"tool_calls": [self.edit]})
        canvas = graph([node("a", "agent", botId="planner")])
        flow = self.ws.create_workflow({"graph": canvas}, actor_id="planner")["workflow"]
        run = self.ws.start_workflow_run(flow["id"], {}, actor_id="planner")["run"]["id"]
        step = self.ws.get_workflow_run(run, {})["run"]["steps"][0]
        self.decide(step["sandboxRequest"], False)
        with self.assertRaises(ApiError) as denied:
            self.ws.retry_workflow_step(step["id"], {}, actor_id="planner")
        self.assertEqual(denied.exception.status, 403)
        self.assertEqual(len(self.calls), 1)
        self.assert_clean()
