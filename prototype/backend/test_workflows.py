import json
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from threading import Barrier, Event
from unittest.mock import Mock

from models import Models
from state import ApiError, Workspace
from test_prototype import test_seed as workspace_seed


def node(key, kind, **fields):
    return {"id": key, "kind": kind, "at": {"x": 0, "y": 0}, "fields": fields}


def graph(nodes, *links):
    return {"nodes": nodes, "edges": [
        {"id": str(i), "type": "text", "from": src, "to": dst, "branch": branch[0] if branch else None}
        for i, (src, dst, *branch) in enumerate(links)
    ], "strokes": []}


def fork(text="ok", op="equals", value="ok"):
    # Use the phone outline's dual inputs. A side prompt must never start
    # the rejected agent. Node order and coordinates disagree with the graph.
    return graph([
        node("join", "output"), node("no", "agent", botId="reviewer"),
        node("yes", "agent", botId="planner"), node("gate", "condition", op=op, value=value),
        node("input", "prompt", text=text), node("hint", "prompt", text="extra"),
        node("start", "trigger"), node("loose", "agent", botId="reviewer"),
    ], ("start", "gate"), ("input", "gate"), ("gate", "yes", "yes"), ("gate", "no", "no"),
       ("hint", "no"), ("yes", "join"), ("no", "join"))


class WorkflowTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = Path(folder.name)
        self.models = Models(self.path / "models.json", include_demo_models=True)
        self.respond = self.models.respond_with_tools = Mock(return_value="answer")
        self.ws = self.reopen()
        self.ws.grant_module("workflows", {"approved": True})

    def reopen(self):
        ws = Workspace(self.path / "state.db", self.models, seed_data=workspace_seed())
        # Run the production worker inline except in the concurrency tests.
        ws._start_workflow_execution = ws._run_workflow_execution
        return ws

    def save(self, canvas):
        return self.ws.create_workflow({"graph": canvas})["workflow"]["id"]

    def get(self, run_id):
        return self.ws.get_workflow_run(run_id, {})["run"]

    def start(self, canvas, **payload):
        return self.get(self.ws.start_workflow_run(self.save(canvas), payload)["run"]["id"])

    def test_restore_is_versioned_scoped_and_preserves_running_snapshots(self):
        old = fork()
        new = graph([node("gate", "approval")])
        key = self.save(old)
        other = self.save(fork("other"))
        self.ws.update_workflow(key, {"title": "renamed", "enabled": True})
        self.assertEqual(self.ws.workflow_versions(key, {})["versions"], [])
        self.assertTrue(self.ws.update_workflow(key, {"graph": new, "baseRevision": 1})["ok"])
        run = self.ws.start_workflow_run(key, {})["run"]
        self.assertEqual(self.get(run["id"])["status"], "approval")
        self.ws.update_workflow(key, {"enabled": False})
        with self.ws.state(write=True) as (_, data):
            flow = next(w for w in data["workflows"] if w["id"] == key)
            flow.update(verifiedRevision=2, verifiedBranches={"gate": ["yes"]})
        ws = self.reopen()
        version, = ws.workflow_versions(key, {})["versions"]
        self.assertEqual((version["kind"], version["revision"]), ("auto", 1))
        self.assertNotIn("graph", version)
        self.assertEqual(ws.workflow_version(key, version["id"], {})["graph"], old)
        with self.assertRaises(ApiError) as missing:
            ws.workflow_version(other, version["id"], {})
        self.assertEqual(missing.exception.status, 404)
        with self.assertRaises(ApiError):
            ws.restore_workflow_version(other, version["id"], {"baseRevision": 1})
        self.assertEqual(ws.workflow_versions(other, {})["versions"], [])
        for base in [True, None, -1]:
            with self.assertRaises(ApiError):
                ws.restore_workflow_version(key, version["id"], {"baseRevision": base})
        with ThreadPoolExecutor(2) as pool:
            replies = list(pool.map(lambda w: w.restore_workflow_version(key, version["id"], {"baseRevision": 2}),
                                    [self.ws, ws]))
        self.assertEqual(sum(r["ok"] for r in replies), 1)
        self.assertTrue(next(r for r in replies if not r["ok"])["conflict"])
        current = self.ws.get_workflow(key)["workflow"]
        self.assertEqual((current["revision"], current["graph"], current["title"]), (3, old, "renamed"))
        self.assertFalse(current["enabled"])
        self.assertNotIn("verifiedRevision", current)
        self.assertNotIn("verifiedBranches", current)
        self.assertEqual(self.get(run["id"])["graph"], new)
        self.assertEqual(self.get(run["id"])["status"], "approval")
        latest, original = ws.workflow_versions(key, {})["versions"]
        self.assertEqual((latest["revision"], latest["kind"]), (2, "restore"))
        self.assertEqual(original, version)
        self.assertEqual(ws.workflow_version(key, latest["id"], {})["graph"], new)
        ws.stop_workflow_run(run["id"], {})
        ws.delete_workflow(key)
        with ws.transaction() as db:
            self.assertEqual(db.execute("SELECT count(*) FROM workflow_versions WHERE workflow_id=?", (key,)).fetchone()[0], 0)

    def test_run_history_cursor_survives_time_ties_new_runs_and_actor_filtering(self):
        key = self.save(graph([node("gate", "approval")]))
        for actor in ("planner", "reviewer", "planner", "planner", "reviewer"):
            self.ws.start_workflow_run(key, {}, actor_id=actor)
        with self.ws.state(write=True) as (_, data):
            for row in data["workflowRuns"]:
                row["startedAt"] = 10
        latest = self.ws.list_workflow_runs(key, {"limit": 2})
        self.assertEqual([r["number"] for r in latest["runs"]], [5, 4])
        self.assertTrue(latest["hasMore"])
        self.ws.start_workflow_run(key, {})
        cursor = {"id": latest["runs"][-1]["id"], "startedAt": 10}
        page = self.ws.list_workflow_runs(key, {"limit": 3, "before": cursor})
        self.assertEqual([r["number"] for r in page["runs"]], [3, 2, 1])
        self.assertFalse(page["hasMore"])
        visible = self.ws.list_workflow_runs(key, {"before": cursor}, actor_id="planner")
        self.assertEqual([r["number"] for r in visible["runs"]], [3, 1])
        with self.assertRaises(ApiError):
            self.ws.list_workflow_runs(key, {"before": cursor}, actor_id="reviewer")
        with self.assertRaises(ApiError):
            self.ws.list_workflow_runs(key, {"before": {**cursor, "startedAt": 11}})

    def test_agent_receives_its_task_and_upstream_material_on_retry(self):
        canvas = graph([node("source", "prompt", text="23 箱"), node("check", "agent", task="核对数量", botId="planner")])
        self.respond.side_effect = [RuntimeError("中断"), "已核对"]
        failed = self.start(canvas)
        self.ws.retry_workflow_step(failed["steps"][-1]["id"], {})
        self.assertEqual(self.get(failed["id"])["status"], "done")
        self.assertEqual(self.respond.call_count, 2)
        for call in self.respond.call_args_list:
            self.assertEqual(json.loads(call.args[1][0]["content"]), {"节点任务": "核对数量", "上游输出": "23 箱"})

    def test_disabled_and_unsupported_runs_do_not_dispatch(self):
        key = self.save(graph([node("gate", "approval")]))
        original = self.ws.start_workflow_run(key, {"requestId": "a", "revision": 1})
        self.ws.update_workflow(key, {"graph": graph([node("worker", "agent", botId="planner")])})
        with self.assertRaises(ApiError) as stale:
            self.ws.start_workflow_run(key, {"requestId": "b", "revision": 1})
        self.assertEqual(stale.exception.status, 409)
        self.assertEqual(self.ws.start_workflow_run(key, {"requestId": "a", "revision": 1})["run"]["id"], original["run"]["id"])
        self.ws.update_workflow(key, {"enabled": False})
        self.assertEqual(self.ws.start_workflow_run(key, {"requestId": "a"})["run"]["id"], original["run"]["id"])
        with self.assertRaises(ApiError):
            self.ws.start_workflow_run(key, {"requestId": "b"})
        for unsupported in (node("start", "trigger", trigger="webhook"), node("start", "trigger", trigger="schedule"),
                            node("end", "output", target="chat")):
            with self.assertRaises(ApiError):
                self.start(graph([node("act", "agent", botId="planner"), unsupported]))
        self.respond.assert_not_called()

    def test_branch_is_exclusive_and_layout_independent(self):
        for text, path, bot in [("ok", "yes", "planner"), ("nope", "no", "reviewer")]:
            for x in (-100, 100):
                with self.subTest(text=text, x=x):
                    canvas = fork(text)
                    canvas["nodes"][1]["at"] = {"x": x, "y": x}
                    canvas["nodes"][2]["at"] = {"x": -x, "y": -x}
                    self.respond.reset_mock()
                    run = self.start(canvas)
                    self.assertEqual(run["status"], "done")
                    self.respond.assert_called_once()
                    self.assertEqual(self.respond.call_args.args[0]["id"], bot)
                    steps = {step["nodeId"]: step for step in run["steps"]}
                    self.assertEqual(steps["gate"]["branch"], path)
                    self.assertEqual(steps[path]["status"], "done")
                    self.assertEqual(steps["no" if path == "yes" else "yes"]["status"], "skipped")
                    self.assertEqual(steps["loose"]["status"], "skipped")
                    self.assertEqual(steps["hint"]["status"], "skipped" if path == "yes" else "done")
                    self.assertEqual(steps["join"]["input"], "answer")
                    self.assertEqual(sum(s["nodeId"] == "join" for s in run["steps"]), 1)

    def test_nested_decision_does_not_reactivate_an_unreachable_branch(self):
        canvas = graph([
            node("t", "trigger"), node("q", "prompt", text="source"),
            node("a", "condition", op="equals", value="source"),
            node("b", "condition", op="contains", value="missing"),
            node("dead", "agent", botId="reviewer"), node("active", "agent", botId="planner"),
            node("ignored", "agent", botId="reviewer"), node("out", "output"),
        ], ("t", "a"), ("q", "a"), ("a", "b", "yes"), ("a", "dead", "no"),
           ("b", "ignored", "yes"), ("b", "active", "no"),
           ("dead", "out"), ("ignored", "out"), ("active", "out"))
        run = self.start(canvas)
        self.respond.assert_called_once()
        self.assertEqual(self.respond.call_args.args[1][0]["content"], "source")
        self.assertEqual([s["branch"] for s in run["steps"] if "branch" in s], ["yes", "no"])
        self.assertEqual(run["steps"][-1]["input"], "answer")

    def test_distinct_requests_keep_independent_approval_states(self):
        canvas = graph([node("a", "approval"), node("b", "output")], ("a", "b"))
        workflow = self.save(canvas)
        one, two = [self.ws.start_workflow_run(workflow, {"requestId": key})["run"] for key in ("one", "two")]
        self.assertNotEqual(one["id"], two["id"])
        self.ws.decide_workflow_step(one["steps"][0]["id"], {"approved": True})
        summary = self.ws.get_workflow(workflow)["workflow"]
        self.assertEqual(summary["running"], "approval")
        self.assertEqual(summary["lastRun"]["number"], two["number"])
        self.ws.stop_workflow_run(two["id"], {})
        self.assertIsNone(self.ws.get_workflow(workflow)["workflow"]["running"])
        self.assertEqual(self.ws.start_workflow_run(workflow, {"requestId": "two"})["run"]["status"], "stopped")

    def test_operators_and_missing_arm(self):
        for text, op, value in [("abc", "contains", "b"), ("", "empty", ""), ("abc", "regex", "^a.c$")]:
            run = self.start(fork(text, op, value))
            self.assertEqual(next(s for s in run["steps"] if s["kind"] == "condition")["branch"], "yes")
        self.respond.reset_mock()
        run = self.start(graph([node("gate", "condition", op="equals", value="abc"),
                                node("yes", "agent", botId="planner")], ("gate", "yes", "yes")))
        self.assertEqual(run["status"], "done")
        self.assertEqual(run["steps"][-1]["status"], "skipped")
        run = self.start(fork("abc", "regex", "["))
        self.assertEqual(run["status"], "failed")
        self.assertIn("正则", run["error"])
        self.respond.assert_not_called()

    def test_approval_resumes_selected_branch_from_snapshot_once(self):
        canvas = fork()
        canvas["nodes"].append(node("check", "approval"))
        canvas["edges"][2]["to"] = "check"
        canvas["edges"].append({"from": "check", "to": "yes"})
        run = self.start(canvas, requestId="approve")
        self.assertEqual(run["status"], "approval")
        self.respond.assert_not_called()
        step_id = run["steps"][-1]["id"]
        self.ws.update_workflow(run["workflowId"], {"graph": fork("changed")})
        self.ws = self.reopen()
        self.ws.decide_workflow_step(step_id, {"approved": True})
        self.assertEqual(self.get(run["id"])["status"], "done")
        self.assertEqual(self.respond.call_args.args[1][0]["content"], "ok")
        with self.assertRaises(ApiError):
            self.ws.decide_workflow_step(step_id, {"approved": True})
        self.respond.assert_called_once()

    def test_rejection_and_stop_cannot_be_bypassed(self):
        for reject in (True, False):
            run = self.start(graph([node("a", "approval"), node("b", "agent", botId="planner")], ("a", "b")))
            step = run["steps"][-1]["id"]
            if reject:
                self.ws.decide_workflow_step(step, {"approved": False})
            else:
                self.ws.stop_workflow_run(run["id"], {})
            with self.assertRaises(ApiError):
                self.ws.retry_workflow_step(step, {})
            with self.assertRaises(ApiError):
                self.ws.decide_workflow_step(step, {"approved": True})
        self.respond.assert_not_called()

    def test_real_retry_reuses_input_keeps_failures_and_continues(self):
        self.respond.side_effect = ["ok", RuntimeError("first"), RuntimeError("second"), "accepted"]
        canvas = fork()
        canvas["nodes"][4] = node("input", "agent", botId="planner", task="prepare")
        canvas["edges"][0]["to"] = "input"
        run = self.start(canvas, requestId="retry")
        self.assertEqual(run["status"], "failed")
        self.assertEqual(self.respond.call_count, 2)
        first = run["steps"][-1]
        self.ws.update_workflow(run["workflowId"], {"graph": fork("changed")})
        self.ws = self.reopen()
        self.ws.retry_workflow_step(first["id"], {})
        failed = self.get(run["id"])
        self.assertEqual((failed["status"], failed["error"]), ("failed", "second"))
        self.assertEqual(self.respond.call_count, 3)
        with self.assertRaises(ApiError):
            self.ws.retry_workflow_step(first["id"], {})
        self.ws.retry_workflow_step(failed["steps"][-1]["id"], {})
        done = self.get(run["id"])
        self.assertEqual((done["status"], done["error"]), ("done", None))
        self.assertEqual([c.args[1][0]["content"] for c in self.respond.call_args_list], ["prepare", "ok", "ok", "ok"])
        attempts = [s for s in done["steps"] if s["nodeId"] == "yes"]
        self.assertEqual([(s["attempt"], s["error"]) for s in attempts], [(1, "first"), (2, "second"), (3, None)])
        self.assertEqual(len({s["id"] for s in attempts}), 3)
        self.assertEqual(done["steps"][-1]["input"], "accepted")
        with self.assertRaises(ApiError):
            self.ws.retry_workflow_step(attempts[-1]["id"], {})

    def test_duplicate_request_is_atomic_across_clients_and_restart(self):
        workflow = self.save(fork())
        clients = [self.ws, self.reopen()]
        barrier = Barrier(2)

        def start(i):
            barrier.wait(timeout=5)
            if i:
                return clients[i].execute_agent_tool("planner", {
                    "tool": "workflows_run", "arguments": {"workflow_id": workflow, "request_id": "same"},
                })["result"]["run"]["id"]
            return clients[i].start_workflow_run(workflow, {"requestId": "same"})["run"]["id"]

        with ThreadPoolExecutor(2) as pool:
            left, right = pool.map(start, range(2))
        self.assertEqual(left, right)
        self.ws = self.reopen()
        self.assertEqual(len(self.ws.list_workflow_runs(workflow, {})["runs"]), 1)
        self.ws.update_workflow(workflow, {"graph": {}})
        replay = self.ws.start_workflow_run(workflow, {"requestId": "same"})["run"]
        self.assertEqual((replay["status"], replay["id"]), ("done", left))
        self.respond.assert_called_once()
        with self.assertRaises(ApiError) as error:
            self.ws.start_workflow_run(workflow, {"requestId": "same", "fromNodeId": "yes"})
        self.assertEqual(error.exception.status, 409)
        self.assertNotEqual(self.start(fork(), requestId="same")["id"], left)

    def test_running_retry_is_not_done_and_stop_discards_late_result(self):
        self.respond.side_effect = RuntimeError("temporary")
        run = self.start(graph([node("a", "agent", botId="planner"), node("b", "agent", botId="reviewer")], ("a", "b")))
        step = run["steps"][-1]["id"]
        entered, release = Event(), Event()

        def wait(*args, **kwargs):
            entered.set()
            release.wait(5)
            return "late"

        self.respond.side_effect = wait
        with ThreadPoolExecutor(1) as pool:
            worker = pool.submit(self.ws.retry_workflow_step, step, {})
            try:
                self.assertTrue(entered.wait(5))
                pending = self.get(run["id"])
                self.assertEqual(pending["status"], "running")
                self.assertEqual(pending["steps"][-1]["status"], "running")
                with self.assertRaises(ApiError):
                    self.ws.retry_workflow_step(step, {})
                self.ws.stop_workflow_step(pending["steps"][-1]["id"], {})
            finally:
                release.set()
            worker.result(5)
        self.assertEqual(self.get(run["id"])["status"], "stopped")
        self.assertEqual(self.respond.call_count, 2)

    def test_explicit_start_and_invalid_graphs(self):
        run = self.start(fork(), fromNodeId="start")
        self.assertEqual(next(s["branch"] for s in run["steps"] if s["nodeId"] == "gate"), "yes")
        self.respond.reset_mock()
        run = self.start(fork(), fromNodeId="no")
        self.assertEqual([s["nodeId"] for s in run["steps"] if s["status"] == "done"], ["hint", "no", "join"])
        self.assertEqual(self.respond.call_args.args[1][0]["content"], "extra")
        for links in [(("a", "b"), ("b", "a")), (("a", "absent"),), (("a", "b", "yes"),)]:
            with self.assertRaises(ApiError):
                self.start(graph([node("a", "agent"), node("b", "agent")], *links))
        with self.assertRaises(ApiError):
            self.start(fork(), fromNodeId="missing")
        with self.assertRaises(ApiError):
            self.start(fork(), requestId=" ")
        self.respond.assert_called_once()
