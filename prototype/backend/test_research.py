import json
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from threading import Event
from unittest.mock import Mock, patch

from models import ModelError, Models
from state import ApiError, Workspace
from test_prototype import test_seed as workspace_seed


def request(key="one", material="货物 23 箱", **options):
    params = {"goal": "核对数量", "plan": ["核对原文", "提取数量"], "input": material,
              "acceptance": "给出数量及原文", "request_id": key}
    if not any(k in options for k in ("path", "workflow_id", "method")):
        params.update(method="核对 {{input}} 中的数量", title="数量提取")
    return {**params, **options}


def accepted(quote="23 箱"):
    return json.dumps({"approved": True, "summary": "已核对 " + quote, "evidence": [quote]})


def fork():
    return {
        "nodes": [{"id": "start", "kind": "trigger"},
                  {"id": "gate", "kind": "condition", "fields": {"op": "contains", "value": "箱"}},
                  {"id": "a", "kind": "agent", "fields": {"task": "统计箱数"}},
                  {"id": "b", "kind": "agent", "fields": {"task": "统计件数"}},
                  {"id": "out", "kind": "output"}],
        "edges": [{"from": "start", "to": "gate"}, {"from": "gate", "to": "a", "branch": "yes"},
                  {"from": "gate", "to": "b", "branch": "no"}, {"from": "a", "to": "out"},
                  {"from": "b", "to": "out"}],
    }


def approval():
    graph = fork()
    graph["nodes"].append({"id": "hold", "kind": "approval"})
    graph["edges"][0]["to"] = "hold"
    graph["edges"].append({"from": "hold", "to": "gate"})
    return graph


class ResearchTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        root = Path(folder.name)
        self.models = Models(root / "models.json", include_demo_models=True)
        self.ws = Workspace(root / "test.db", self.models, seed_data=workspace_seed())
        self.ws._start_workflow_execution = self.ws._run_workflow_execution
        self.models.respond_with_tools = self.respond = Mock()
        for module in ("threads", "workflows"):
            self.ws.grant_module(module, {"approved": True})
        self.ws.update_bot("planner", {"research_enabled": True})

    def tool(self, name, args=None, bot="planner"):
        return self.ws.execute_agent_tool(bot, {"tool": name, "arguments": args or {}})["result"]

    def task(self, result):
        return self.ws.get_thread(result["taskId"])["thread"]

    def test_permission_is_opt_in_bound_to_bot_and_model_and_not_delegable(self):
        other = self.ws.create_bot({"name": "other", "model_id": "demo-planner"})
        with self.assertRaises(ApiError) as denied:
            self.tool("research_start", request(), other["id"])
        self.assertEqual(denied.exception.status, 403)
        with self.assertRaises(ApiError):
            self.tool("workflows_create", {"title": "escape"}, other["id"])
        exposed = {x["function"]["name"] for x in self.ws.tools_for_bot(other)}
        self.assertFalse({"research_start", "research_paths", "workflows_run"} & exposed)
        self.ws.update_bot("planner", {"manage_team": True})
        for name, args in [("bots_create", {"name": "new", "research_enabled": True}),
                           ("bots_update", {"bot_id": other["id"], "research_enabled": True}),
                           ("capabilities_grant", {"bot_id": other["id"], "capabilities": ["research.manage"]})]:
            with self.assertRaises(ApiError):
                self.tool(name, args)
        self.ws.update_bot("planner", {"model_id": "demo-reviewer"})
        with self.assertRaises(ApiError):
            self.tool("research_paths")
        self.assertFalse(self.ws.list_workflows()["workflows"])
        self.respond.assert_not_called()

    def test_module_gate_and_no_raw_tool_bypass(self):
        self.ws.revoke_module("workflows")
        with self.assertRaises(ApiError) as blocked:
            self.tool("research_start", request())
        self.assertEqual(blocked.exception.status, 403)
        self.ws.grant_module("workflows", {"approved": True})
        with self.assertRaises(ApiError):
            self.tool("research_paths")
        self.ws.update_bot("planner", {"research_enabled": True})
        with self.assertRaises(ApiError):
            self.ws._model_tool(self.ws.snapshot()["bots"][0], "research_start", request())
        unassigned = self.ws.create_bot({"name": "未接模型"})
        with self.assertRaises(ApiError):
            self.ws.update_bot(unassigned["id"], {"research_enabled": True})

    def test_draw_try_publish_and_reuse_with_new_variable(self):
        self.respond.side_effect = ["23 箱", accepted(), "7 件", accepted("7 件"), "8 件", accepted("8 件")]
        one = self.tool("research_start", request(path=fork(), title="物流核对"))
        self.assertTrue(one["trial"])
        task = self.task(one)
        self.assertEqual(task["status"], "completed")
        self.assertEqual(task["research"]["review"]["evidence"], ["23 箱"])
        self.assertEqual(task["research"]["plan"], ["核对原文", "提取数量"])
        path = self.tool("research_paths")["paths"][0]
        self.assertFalse(path["verified"])
        self.assertEqual(path["untested_branches"], [{"node": "gate", "branch": "no"}])
        self.assertEqual(path["verified_branches"], {"gate": ["yes"]})
        diagram = self.ws.get_workflow(one["workflowId"])["workflow"]["graph"]
        self.assertTrue(all("at" in n for n in diagram["nodes"]))
        self.assertNotIn("23", json.dumps(diagram, ensure_ascii=False))
        two = self.tool("research_start", request("two", "零件 7 件", workflow_id=path["workflow_id"], revision=1))
        self.assertTrue(two["trial"])
        self.assertEqual(self.tool("research_paths")["paths"][0]["verified_branches"], {"gate": ["yes", "no"]})
        self.assertTrue(self.tool("research_paths")["paths"][0]["verified"])
        three = self.tool("research_start", request("three", "零件 8 件", workflow_id=path["workflow_id"], revision=1))
        self.assertFalse(three["trial"])
        self.assertEqual(self.task(three)["research"]["review"]["evidence"], ["8 件"])
        self.assertEqual(len(self.ws.list_workflows()["workflows"]), 1)
        self.assertEqual(self.task(two)["status"], "completed")
        for result, branch in [(one, "a"), (two, "b")]:
            run = self.ws.get_workflow_run(result["runId"], {})["run"]
            self.assertEqual([s["nodeId"] for s in run["steps"] if s["kind"] == "agent" and s["status"] == "done"], [branch])
        self.ws.research.review(two["runId"])
        self.assertEqual(self.respond.call_count, 6)
        for call in self.respond.call_args_list:
            self.assertFalse(call.args[2])
        with self.assertRaises(ApiError):
            self.ws.start_workflow_run(one["workflowId"], {})
        with self.assertRaises(ApiError):
            self.tool("workflows_update", {"workflow_id": one["workflowId"], "title": "escape"})

    def test_existing_canvas_and_revision_change(self):
        graph = fork()
        for node in graph["nodes"]:
            if node["kind"] == "agent":
                node["fields"]["botId"] = "direct:planner"
        workflow = self.ws.create_workflow({"graph": graph})["workflow"]
        self.respond.side_effect = ["23 箱", accepted()]
        result = self.tool("research_start", request(workflow_id=workflow["id"]))
        self.assertEqual(self.task(result)["status"], "completed")
        self.assertEqual(self.ws.get_workflow(workflow["id"])["workflow"]["graph"], graph)
        self.ws.update_workflow(workflow["id"], {"graph": graph})
        self.assertFalse(self.tool("research_paths")["paths"][0]["verified"])
        with self.assertRaises(ApiError):
            self.tool("research_start", request("new", workflow_id=workflow["id"], revision=1))

    def test_unverified_results_cannot_publish(self):
        for i, review in enumerate(["ok", '{"approved":true}', accepted("不存在的证据"),
                                    '{"approved":false,"summary":"需要补查"}']):
            self.respond.side_effect = ["answer", review]
            job = self.tool("research_start", request(str(i)))
            self.assertEqual(self.task(job)["research"]["phase"], "review_failed" if i < 2 else "needs_revision")
            if i >= 2:
                with self.assertRaises(ApiError) as conflict:
                    self.ws.retry_research_review(job["runId"], {"attempt": 1})
                self.assertEqual(conflict.exception.status, 409)
        self.assertFalse(any(path["verified"] for path in self.tool("research_paths")["paths"]))

    def test_review_retry_keeps_the_original_execution_and_rejects_duplicate_attempts(self):
        self.respond.side_effect = ["23 箱", ModelError("sensitive error"), "invalid verdict", accepted()]
        self.ws.research.start_review = self.ws.research.review
        job = self.tool("research_start", request(path=fork()))
        run_id = job["runId"]
        first = self.ws.get_workflow_run(run_id, {})["run"]
        self.assertEqual(first["research"]["phase"], "review_failed")
        self.assertEqual(first["research"]["reviewAttempt"], 1)
        self.assertNotIn("sensitive error", str(self.task(job)))
        self.assertNotIn("signature", first["research"])
        self.assertNotIn("material", first["research"])
        self.assertNotIn("research", self.ws.list_workflow_runs(job["workflowId"], {})["runs"][0])
        with self.assertRaises(ApiError):
            self.ws.retry_research_review(run_id, {"attempt": True})
        def retry(_):
            try:
                return self.ws.retry_research_review(run_id, {"attempt": 1})["attempt"]
            except ApiError as exc:
                return exc.status
        with ThreadPoolExecutor(3) as pool:
            self.assertEqual(sorted(pool.map(retry, range(3))), [2, 409, 409])
        self.assertEqual(self.task(job)["research"]["phase"], "review_failed")
        self.assertEqual(self.task(job)["research"]["reviewAttempt"], 2)
        self.ws.retry_research_review(run_id, {"attempt": 2})
        last = self.ws.get_workflow_run(run_id, {})["run"]
        self.assertEqual(last["research"]["phase"], "completed")
        self.assertEqual(last["research"]["review"]["evidence"], ["23 箱"])
        self.assertEqual(last["steps"], first["steps"])
        self.assertEqual(len(self.ws.list_workflow_runs(job["workflowId"], {})["runs"]), 1)
        self.assertEqual(self.respond.call_count, 4)
        self.assertEqual(sum("[研究执行]" in call.kwargs["instructions_extra"] for call in self.respond.call_args_list), 1)
        self.assertEqual([m["researchRunId"] for m in self.task(job)["threadMessages"] if "researchRunId" in m], [run_id])
        with self.assertRaises(ApiError):
            self.ws.retry_research_review(run_id, {"attempt": 3})

    def test_review_retry_requires_current_authorization_and_matching_thread_turn(self):
        self.respond.side_effect = ["23 箱", ModelError("offline")]
        job = self.tool("research_start", request())
        self.ws.update_bot("planner", {"research_enabled": False})
        with self.assertRaises(ApiError) as denied:
            self.ws.retry_research_review(job["runId"], {"attempt": 1})
        self.assertEqual(denied.exception.status, 403)
        self.ws.update_bot("planner", {"research_enabled": True})
        self.ws._start_thread_worker = self.ws._run_thread
        self.respond.side_effect = ["新的私有答复"]
        self.ws.send_thread_message(job["taskId"], {"text": "另一轮的私有问题"})
        with self.assertRaises(ApiError) as stale:
            self.ws.retry_research_review(job["runId"], {"attempt": 1})
        self.assertEqual(stale.exception.status, 409)
        detail = self.ws.get_workflow_run(job["runId"], {})["run"]["research"]
        self.assertEqual(detail["phase"], "review_failed")
        self.assertNotIn("私有", str(detail))
        self.assertEqual(self.respond.call_count, 3)

    def test_approval_only_by_user_and_revocation_invalidates_continuation(self):
        result = self.tool("research_start", request(path=approval()))
        task = self.task(result)
        self.assertEqual(task["status"], "pending_approval")
        self.assertEqual([m["researchRunId"] for m in task["threadMessages"] if "researchRunId" in m], [result["runId"]])
        self.assertNotIn("等待人工审批", [m["text"] for m in task["threadMessages"]])
        step = task["research"]["stepId"]
        with self.assertRaises(ApiError):
            self.tool("workflows_decide_step", {"step_id": step, "approved": True})
        with self.assertRaises(ApiError):
            self.ws.decide(task["id"], {"approved": True})
        self.ws.update_bot("planner", {"research_enabled": False})
        with self.assertRaises(ApiError):
            self.ws.decide_workflow_step(step, {"approved": True})
        self.assertEqual(self.task(result)["status"], "stopped")
        self.respond.assert_not_called()

    def test_research_failure_retry_keeps_one_task_and_one_review(self):
        self.respond.side_effect = [ModelError("offline"), "23 箱", accepted()]
        job = self.tool("research_start", request())
        task = self.task(job)
        self.assertEqual(task["status"], "failed")
        self.ws.retry_workflow_step(task["research"]["stepId"], {})
        self.assertEqual(self.task(job)["status"], "completed")
        duplicate = self.tool("research_start", request())
        self.assertEqual(job["taskId"], duplicate["taskId"])
        self.assertEqual(self.respond.call_count, 3)
        self.assertEqual(len(self.ws.list_threads()["threads"]), 1)
        self.assertEqual(len(self.ws.list_workflow_runs(job["workflowId"], {})["runs"]), 1)

    def test_stop_during_review_discards_uncommitted_delivery(self):
        entered, release = Event(), Event()

        def respond(*args, **kwargs):
            if "研究复核" in kwargs["instructions_extra"]:
                entered.set()
                release.wait(5)
                return accepted()
            return "23 箱"

        self.respond.side_effect = respond
        with ThreadPoolExecutor(1) as pool:
            worker = pool.submit(self.tool, "research_start", request())
            try:
                self.assertTrue(entered.wait(5))
                self.ws.update_bot("planner", {"research_enabled": False})
            finally:
                release.set()
            result = worker.result(5)
        self.assertEqual(self.task(result)["status"], "stopped")
        self.assertNotIn("verifiedRevision", self.ws.get_workflow(result["workflowId"])["workflow"])

    def test_canvas_stop_while_review_pending_keeps_native_step_results(self):
        self.respond.side_effect = ["23 箱", accepted()]
        with patch.object(self.ws.research, "review"):
            job = self.tool("research_start", request())
        activity = self.ws.snapshot(compact=True)["workflowActivity"][job["workflowId"]]
        self.assertEqual(activity["review"]["phase"], "review_pending")
        self.ws.stop_workflow_run(job["runId"], {})
        self.ws.research.review(job["runId"])
        self.assertEqual(self.task(job)["status"], "stopped")
        self.assertEqual(self.respond.call_count, 1)
        self.assertEqual(self.ws.get_workflow_run(job["runId"], {})["run"]["status"], "done")
        self.assertFalse(self.tool("research_paths")["paths"][0]["verified"])

    def test_concurrent_requests_reserve_one_task_and_one_path(self):
        self.respond.side_effect = ["23 箱", accepted()]
        with ThreadPoolExecutor(4) as pool:
            receipts = list(pool.map(lambda _: self.tool("research_start", request()), range(4)))
        self.assertEqual(len({item["taskId"] for item in receipts}), 1)
        self.assertEqual(len({item["runId"] for item in receipts}), 1)
        self.assertEqual(len(self.ws.list_workflows()["workflows"]), 1)
        self.assertEqual(self.respond.call_count, 2)

    def test_group_message_and_quote_bound_by_host_delivery_once(self):
        source = self.ws.send("welcome", {"text": "货物 23 箱", "invoke_bots": False})["message"]

        def respond(bot, history, tools, execute, **kwargs):
            if "[研究执行]" in kwargs["instructions_extra"]:
                self.assertIn("货物 23 箱", history[0]["content"])
                return "23 箱"
            if "研究复核" in kwargs["instructions_extra"]:
                return accepted()
            self.assertIn("research_start", {t["function"]["name"] for t in tools})
            return execute("research_start", {**request(material="货物"), "conversation_id": "other"})

        self.respond.side_effect = respond
        payload = {"text": "@方案助手 请研究引用材料", "reply_to": source["id"], "invoke_bots": True,
                   "bot_ids": ["planner"], "message_id": "message-test-0001"}
        self.ws.send("welcome", payload)
        self.ws.send("welcome", payload)
        messages = [m for m in self.ws.snapshot()["messages"] if m["reply_to"] == payload["message_id"]]
        self.assertEqual(len(messages), 2)
        self.assertIn("已开始研究", messages[0]["text"])
        self.assertIn("已核对", messages[1]["text"])
        self.assertTrue(all(m["conversation_id"] == "welcome" for m in messages))
        self.assertEqual(self.respond.call_count, 3)
        meta = self.ws.snapshot(compact=True)["tasks"][0]["research"]
        self.assertEqual(meta["phase"], "completed")
        self.assertEqual(meta["runId"], messages[0]["researchRunId"])
        self.assertNotIn("researchRunId", messages[1])
        self.assertNotIn("material", meta)

    def test_user_thread_is_adopted_and_not_nested(self):
        self.ws._start_thread_worker = self.ws._run_thread

        def respond(bot, history, tools, execute, **kwargs):
            if "[研究执行]" in kwargs["instructions_extra"]:
                return "23 箱"
            if "研究复核" in kwargs["instructions_extra"]:
                return accepted()
            return execute("research_start", request())

        self.respond.side_effect = respond
        result = self.ws.create_thread({"bot_id": "direct:planner", "text": "核对 23 箱"})
        self.assertEqual(self.task(result)["research"]["phase"], "completed")
        self.assertEqual(len(self.ws.list_threads()["threads"]), 1)
        with self.assertRaises(ApiError):
            self.tool("threads_message", {"thread_id": result["taskId"], "text": "再执行"})

    def test_restart_resumes_review_but_does_not_repeat_an_uncertain_step(self):
        self.respond.side_effect = ["23 箱", accepted()]
        with patch.object(self.ws.research, "review"):
            job = self.tool("research_start", request())
        self.assertEqual(self.task(job)["research"]["phase"], "review_pending")
        with patch.object(self.ws, "_start_workflow_execution"):
            interrupted = self.tool("research_start", request("interrupted"))
        self.ws.research.start_review = self.ws.research.review
        self.ws.research.recover()
        self.ws.research.recover()
        self.assertEqual(self.task(job)["research"]["phase"], "completed")
        self.assertEqual(self.task(interrupted)["status"], "failed")
        self.assertIn("结果未知", self.task(interrupted)["result"])
        self.assertEqual(self.respond.call_count, 2)

    def test_changed_method_with_same_id_is_a_conflict_even_after_thread_continues(self):
        self.respond.side_effect = ["23 箱", accepted(), "仅补充说明"]
        first = self.tool("research_start", request())
        self.ws._start_thread_worker = self.ws._run_thread
        self.ws.send_thread_message(first["taskId"], {"text": "再说明一下"})
        self.assertEqual(self.tool("research_start", request())["runId"], first["runId"])
        with self.assertRaises(ApiError) as conflict:
            self.tool("research_start", request(method="其他方法"))
        self.assertEqual(conflict.exception.status, 409)
        self.assertEqual(self.respond.call_count, 3)
        self.assertFalse(self.tool("threads_list")["threads"])
        self.assertFalse(self.tool("workflows_list")["workflows"])

    def test_unaddressed_group_and_tool_followup_cannot_start_research(self):
        self.respond.return_value = "收到"
        self.ws.send("welcome", {"text": "闲聊", "invoke_bots": True})
        self.assertTrue(self.respond.call_count)
        self.ws._start_thread_worker = self.ws._run_thread
        thread = self.ws.create_thread({"bot_id": "planner", "text": "用户发起"})
        self.assertIn("research_start", {t["function"]["name"] for t in self.respond.call_args.args[2]})
        self.tool("threads_message", {"thread_id": thread["taskId"], "text": "模型代发"})
        for call in [*self.respond.call_args_list[:-2], self.respond.call_args]:
            self.assertNotIn("research_start", {t["function"]["name"] for t in call.args[2]})

    def test_leaving_group_stops_only_that_groups_research(self):
        msg = self.ws.send("welcome", {"text": "核对 23 箱", "invoke_bots": False})["message"]
        origin = {"conversationId": "welcome", "messageId": msg["id"]}
        group = self.ws.research.call("planner", "research_start", request(path=approval()), origin, "demo-planner")
        other = self.tool("research_start", request(path=approval()))
        self.ws.update_group("welcome", {"member_ids": ["reviewer"]})
        self.assertEqual(self.task(group)["status"], "stopped")
        self.assertEqual(self.task(other)["status"], "pending_approval")
        self.respond.assert_not_called()

    def test_output_must_be_derived_from_an_agent_on_this_route(self):
        path = fork()
        path["edges"] = path["edges"][:-2] + [{"from": "start", "to": "out"}]
        self.respond.side_effect = ["23 箱", accepted()]
        result = self.tool("research_start", request(path=path))
        self.assertEqual(self.task(result)["research"]["phase"], "needs_revision")
        self.assertEqual(self.respond.call_count, 1)
        self.assertFalse(self.tool("research_paths")["paths"][0]["verified"])

    def test_upstream_model_change_invalidates_grant_but_renaming_does_not(self):
        config = {"name": "核对", "base_url": "http://127.0.0.1:8000/v1", "model": "first"}
        model_id = self.ws.create_model(config)["model"]["id"]
        self.ws.update_bot("planner", {"model_id": model_id, "research_enabled": True})
        pending = self.tool("research_start", request(path=approval()))
        self.ws.update_model(model_id, {**config, "name": "新名称"})
        self.assertTrue(self.tool("research_paths")["paths"])
        self.ws.update_model(model_id, {**config, "model": "second"})
        self.assertEqual(self.task(pending)["status"], "stopped")
        with self.assertRaises(ApiError):
            self.tool("research_paths")

    def test_broken_or_cross_bot_path_leaves_no_partial_data(self):
        bad = fork()
        bad["nodes"][2]["fields"]["botId"] = "reviewer"
        with self.assertRaises(ApiError):
            self.tool("research_start", request(path=bad))
        bad = fork()
        bad["edges"][1].pop("branch")
        with self.assertRaises(ApiError):
            self.tool("research_start", request(path=bad))
        self.assertFalse(self.ws.list_threads()["threads"])
        self.assertFalse(self.ws.list_workflows()["workflows"])
