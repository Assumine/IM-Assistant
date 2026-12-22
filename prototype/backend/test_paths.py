import json
import os
import shutil
import subprocess
import tempfile
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from threading import Event, current_thread
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.request import Request, urlopen

import plugin_runtime
import plugin_worker
from api_fields import ApiError
from models import Models
from plugin_catalog import BUNDLED, Source
from plugin_spec import Plan, check_plugin
from server import LocalServer
from state import Workspace
from test_prototype import running, test_seed as seed


def tally(version=""):
    return [{"id": "s1", "kind": "tool", "tool": "vote-tally" + version,
             "params": {"ballots": "$trigger.input.ballots"}},
            {"id": "end", "kind": "output", "from": "$s1.out.ranked"}]


SAMPLE = {"ballots": [{"option": x} for x in ("A", "B", "B")]}
RANK = [{"option": "B", "count": 2}, {"option": "A", "count": 1}]
GATE = {"id": "gate", "kind": "approval", "message": "确认继续"}


class PathTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        config = self.root / "models.json"
        config.write_text(json.dumps({"models": [dict(id="example", model="local", name="Example",
                                                        base_url="http://127.0.0.1:9/v1")]}))
        self.models = Models(config, include_demo_models=True)
        data = seed()
        data["bots"][0].update(model_id="example", instructions="聊天身份不能传递")
        self.ws = Workspace(self.root / "state.db", self.models, seed_data=data)
        self.paths = self.ws.paths
        self.plugins = self.paths.plugins
        self.ws.grant_module("workflows", {"approved": True})

    def enable(self, name="vote-tally", ver="1.3.0", bot="planner"):
        meta = dict(name=name, version=ver)
        self.plugins.install(meta)
        self.plugins.configure(dict(**meta, bot_id=bot, enabled=True, confirmed=True,
                                    permissions=self.plugins.index[name]["versions"][ver]["permissions"]))

    def save(self, steps, bot="planner"):
        return self.paths.save(dict(title="测试路径", bind_bot=bot, steps=steps))["path"]["id"]

    def start(self, key, value=SAMPLE, req="r1"):
        return self.paths.start(key, "runs", dict(revision=1, request_id=req, input=value))["run"]["id"]

    def await_run(self, key, status="done"):
        end = time.monotonic() + 20
        while time.monotonic() < end:
            run = self.paths.get(key, {})["run"]
            if run["status"] != "running":
                self.assertEqual(run["status"], status, run)
                return run
            time.sleep(0.05)
        self.fail("运行超时")

    def test_python_node_contract_hashes_and_condition_fail_closed(self):
        code = (
            "import json\n"
            "x = input.get('temp_c')\n"
            "ok = isinstance(x, (int, float)) and -60 <= x <= 60\n"
            "print(json.dumps({'verdict': 'yes' if ok else 'no', "
            "'data': {'temp_c': x, 'temp_missing': x is None}, "
            "'errors': [] if ok else [{'class': 'missing_field', 'field': 'temp_c'}], "
            "'metrics': {'rows': 1}, 'evidence': []}))"
        )
        steps = [
            {"id": "start", "kind": "trigger", "input_schema": {"type": "object"}},
            {"id": "check", "kind": "python", "input": {"temp_c": "$trigger.input.temp_c"},
             "input_schema": {"type": "object", "properties": {"temp_c": {"type": "number"}}, "required": ["temp_c"]},
             "output_schema": {"type": "object", "properties": {"verdict": {"type": "string"}, "data": {"type": "object"},
                                                                 "errors": {"type": "array"}, "metrics": {"type": "object"},
                                                                 "evidence": {"type": "array"}},
                                "required": ["verdict", "data", "errors", "metrics", "evidence"]},
             "code": code, "imports_allow": ["json"], "timeout_ms": 5000, "memory_limit": 64,
             "network": False, "fs_write": False,
             "next": "route"},
            {"id": "route", "kind": "condition", "on": "$check.out.verdict", "op": "eq", "value": "yes", "yes": "ok", "no": "missing"},
            {"id": "ok", "kind": "output", "from": "$check.out.data"},
            {"id": "missing", "kind": "output", "from": "$check.out.errors"},
        ]
        key = self.save(steps)
        with patch("plugin_runtime.sandbox_python_node", return_value={
            "verdict": "yes", "data": {"temp_c": 3.2, "temp_missing": False}, "errors": [],
            "metrics": {"rows": 1}, "evidence": []}):
            run = self.await_run(self.start(key, {"temp_c": 3.2}, req="py-ok"))
        self.assertEqual(run["result"], {"temp_c": 3.2, "temp_missing": False})
        py_step = next(s for s in run["steps"] if s["step_id"] == "check")
        self.assertEqual(py_step["code_sha256"], __import__("hashlib").sha256(code.encode()).hexdigest())
        self.assertEqual(len(py_step["input_sha256"]), 64)
        self.assertEqual(len(py_step["output_sha256"]), 64)

        with patch("plugin_runtime.docker_image", return_value=None):
            run = self.await_run(self.start(key, {"temp_c": 3.2}, req="py-missing-runtime"), status="failed")
        self.assertIn("隔离 Python", run["error"])
        self.assertEqual(next(s for s in run["steps"] if s["step_id"] == "check")["failure_class"], "internal")

    def test_weather_plan_contract_runs_with_fixture_and_missing_source_fails_closed(self):
        plan = json.loads((Path(__file__).resolve().parent.parent / "examples" / "weather-plan.json").read_text(encoding="utf-8"))
        self.assertEqual(plan["steps"][1]["kind"], "python")
        self.assertEqual(plan["steps"][1]["code_sha256"], __import__("hashlib").sha256(plan["steps"][1]["code"].encode()).hexdigest())
        fixture = json.loads((Path(__file__).resolve().parent.parent / "examples" / "weather-source.json").read_text(encoding="utf-8"))
        steps = [dict(step) for step in plan["steps"]]
        for step in steps:
            step.pop("next", None) if False else None
        key = self.save(steps)
        # The example uses a Python runtime; supply a deterministic test execution matching the node contract.
        def fake_python(node, runtime_input, timeout_ms, code_sha256):
            raw = runtime_input["input"].get("raw_source", {})
            values = raw.get("values", [])
            errors = []
            if not raw.get("source") or not raw.get("fetched_at"):
                errors.append({"class": "missing_field", "field": "source"})
            if not isinstance(values, list) or len(values) != 24:
                errors.append({"class": "missing_field", "field": "hourly"})
            for item in values:
                temp = item.get("temp_c")
                if not isinstance(temp, (int, float)) or not -60 <= temp <= 60:
                    errors.append({"class": "out_of_range", "field": "temp_c"})
                    break
            return {"verdict": "yes" if not errors else "no", "data": {"temps": values, "missing": bool(errors)},
                    "errors": errors, "metrics": {"rows": len(values)}, "evidence": [{"source": raw.get("source", "")}]}
        with patch("plugin_runtime.sandbox_python_node", side_effect=fake_python):
            ok = self.await_run(self.start(key, {"raw_source": fixture}, req="weather-ok"))
            missing = self.await_run(self.start(key, {"raw_source": {}}, req="weather-no"))
        self.assertEqual(ok["result"]["verdict"], "yes")
        self.assertEqual(missing["result"]["verdict"], "no")
        self.assertTrue(missing["result"]["errors"])

    def test_run_history_endpoint_and_snapshot(self):
        self.enable("vote-tally")
        steps = [
            {"id": "s1", "kind": "tool", "tool": "vote-tally", "params": {"ballots": "$trigger.input.ballots"}},
            {"id": "end", "kind": "output", "from": "$s1.out.ranked"},
        ]
        key = self.save(steps)
        run = self.await_run(self.start(key, SAMPLE, req="history-1"))
        self.assertEqual(run["path"]["id"], key)
        self.assertEqual([step["id"] for step in run["path"]["steps"]], ["s1", "end"])
        self.assertEqual(run["result"], RANK)
        listing = self.paths.runs(key, {})
        self.assertEqual([item["status"] for item in listing["runs"]], ["done"])
        with self.assertRaises(ApiError):
            self.paths.runs("missing-path", {})

    def test_local_python_runtime_runs_when_explicitly_enabled(self):
        code = (
            "import json\n"
            "# 中文注释也必须通过 UTF-8 输入传递\n"
            "x = input.get('temp_c')\n"
            "ok = isinstance(x, (int, float)) and -60 <= x <= 60\n"
            "print(json.dumps({'verdict': 'yes' if ok else 'no', "
            "'data': {'temp_c': x}, 'errors': [] if ok else [{'class': 'out_of_range'}], "
            "'metrics': {'rows': 1}, 'evidence': []}, ensure_ascii=False))\n"
        )
        steps = [
            {"id": "start", "kind": "trigger", "input_schema": {"type": "object"}},
            {"id": "check", "kind": "python", "input": {"temp_c": "$trigger.input.temp_c"},
             "input_schema": {"type": "object", "properties": {"temp_c": {"type": "number"}}, "required": ["temp_c"]},
             "output_schema": {"type": "object", "required": ["verdict", "data", "errors", "metrics", "evidence"]},
             "code": code, "imports_allow": ["json"], "timeout_ms": 5000, "memory_limit": 64,
             "network": False, "fs_write": False, "next": "end"},
            {"id": "end", "kind": "output", "from": "$check.out"},
        ]
        key = self.save(steps)
        with patch.dict(os.environ, {"IM_PLUGIN_PYTHON_RUNTIME": "local"}), patch("plugin_runtime.docker_image", return_value=None):
            run = self.await_run(self.start(key, {"temp_c": 12}, req="local-py"))
        self.assertEqual(run["result"]["verdict"], "yes")
        self.assertEqual(run["result"]["data"]["temp_c"], 12)
        step = next(item for item in run["steps"] if item["step_id"] == "check")
        self.assertEqual(len(step["code_sha256"]), 64)
        self.assertEqual(len(step["output_sha256"]), 64)

    def test_enabled_plugin_actions_are_direct_bot_tools(self):
        self.enable("research-notes", "1.0.0", bot="planner")
        with self.ws.state() as (_, data):
            bot = next(item for item in data["bots"] if item["id"] == "planner")
        names = {item["function"]["name"] for item in self.ws.tools_for_bot(bot)}
        self.assertTrue({"plugin__research_notes__write", "plugin__research_notes__read",
                         "plugin__research_notes__format", "plugin__research_notes__extract_tags"} <= names)
        written = self.ws.execute_agent_tool("planner", {
            "tool": "plugin__research_notes__write", "arguments": {"text": "来自插件工具"},
        })
        self.assertEqual(written["result"], {"saved": True})
        read = self.ws.execute_agent_tool("planner", {
            "tool": "plugin__research_notes__read", "arguments": {},
        })
        self.assertEqual(read["result"], {"text": "来自插件工具"})
        self.paths.plugins.configure({"bot_id": "planner", "name": "research-notes", "enabled": False})
        with self.ws.state() as (_, data):
            bot = next(item for item in data["bots"] if item["id"] == "planner")
        names = {item["function"]["name"] for item in self.ws.tools_for_bot(bot)}
        self.assertNotIn("plugin__research_notes__read", names)
        with self.assertRaises(ApiError):
            self.ws.execute_agent_tool("planner", {"tool": "plugin__research_notes__read", "arguments": {}})
        self.enable("web-research", "1.0.0", bot="planner")
        with self.ws.state() as (_, data):
            bot = next(item for item in data["bots"] if item["id"] == "planner")
        names = {item["function"]["name"] for item in self.ws.tools_for_bot(bot)}
        self.assertTrue({"plugin__web_research__search", "plugin__web_research__fetch"} <= names)

    def test_condition_missing_field_routes_no(self):
        steps = [
            {"id": "start", "kind": "trigger", "input_schema": {"type": "object"}},
            {"id": "route", "kind": "condition", "on": "$trigger.input.temperature", "op": "gt", "value": 30,
             "yes": "hot", "no": "cold"},
            {"id": "hot", "kind": "output", "from": "$trigger.input"},
            {"id": "cold", "kind": "output", "from": "$trigger.input"},
        ]
        key = self.save(steps)
        run = self.await_run(self.start(key, {}, req="condition-missing"))
        self.assertEqual(run["result"], {})
        self.assertEqual(next(s for s in run["steps"] if s["step_id"] == "route")["output"], False)

    def test_python_node_rejects_bad_contract_and_fails_closed_condition(self):
        base = {"id": "start", "kind": "trigger", "input_schema": {"type": "object"}}
        bad = {"id": "py", "kind": "python", "input": {"x": "$trigger.input.x"},
               "input_schema": {"type": "object", "required": ["x"], "properties": {"x": {"type": "number"}}},
               "output_schema": {"type": "object", "required": ["verdict"], "properties": {"verdict": {"type": "string"}}},
               "code": "print('{}')", "imports_allow": ["json"], "timeout_ms": 5000, "memory_limit": 64,
               "network": False, "fs_write": False, "next": "route"}
        route = {"id": "route", "kind": "condition", "on": "$py.out.verdict", "op": "eq", "value": "yes", "yes": "yes", "no": "no"}
        yes = {"id": "yes", "kind": "output", "from": "$py.out"}
        no = {"id": "no", "kind": "output", "from": "$trigger.input"}
        with self.assertRaises(ApiError):
            self.save([base, {**bad, "code_sha256": "0" * 64}, route, yes, no])
        with self.assertRaises(ApiError):
            self.save([base, {**bad, "imports_allow": ["requests"]}, route, yes, no])
        key = self.save([base, bad, route, yes, no])
        with patch("plugin_runtime.sandbox_python_node", return_value={"wrong": True}):
            run = self.await_run(self.start(key, {"x": 1}, req="py-schema"), status="failed")
        self.assertIn("输出 schema", run["error"])
        self.assertEqual(next(s for s in run["steps"] if s["step_id"] == "py")["failure_class"], "contract_violation")

    def test_http_catalog_configuration_and_idempotent_run(self):
        with running(LocalServer(0, self.ws, None)) as base:
            def call(uri, payload=None, status=200, method=None):
                req = Request(base + "/api/" + uri, method=method, headers={"Content-Type": "application/json"},
                              data=None if payload is None else json.dumps(payload).encode())
                try:
                    response = urlopen(req, timeout=15)
                except HTTPError as error:
                    response = error
                with response:
                    result = json.load(response)
                    self.assertEqual(response.status, status, result)
                    return result

            self.assertFalse(call("plugins")["grants"])
            call("plugins/refresh", {})
            key = call("paths", dict(title="vote", steps=tally("@1.3.0"), bind_bot="planner"))["path"]["id"]
            route = "paths/" + key
            payload = dict(revision=1, input=SAMPLE, request_id="test")
            call(route + "/runs", payload, 403)
            install = dict(name="vote-tally", version="1.3.0")
            call("plugins/install", install)
            call(route + "/runs", payload, 403)
            config = dict(**install, bot_id="planner", enabled=True)
            call("plugins/configure", config, 403)
            call("plugins/configure", dict(**config, confirmed=True, permissions=["http:bad.test"]), 403)
            call("plugins/configure", dict(**config, confirmed=True, permissions=[]))
            self.assertTrue(call(route + "/preflight", payload)["ok"])
            self.assertFalse(call("paths")["runs"])
            with ThreadPoolExecutor(3) as pool:
                results = list(pool.map(lambda _: call(route + "/runs", payload)["run"]["id"], range(3)))
            self.assertEqual(len(set(results)), 1)
            run_id = results[0]
            run = self.await_run(run_id)
            self.assertEqual(run["result"], RANK)
            self.assertEqual(call("path-runs/" + run_id)["run"]["steps"][0]["version"], "1.3.0")
            self.assertEqual(len(call("paths")["runs"]), 1)
            call(route + "/runs", {**payload, "input": {}}, 409)
            call("plugins/configure", {**config, "enabled": False})
            self.assertEqual(call(route + "/runs", payload)["run"]["id"], run_id)
            call(route + "/runs", {**payload, "request_id": "new"}, 403)
            call(route, method="DELETE")
            self.assertEqual(call("path-runs/" + run_id)["run"]["result"], RANK)

    def test_validation_and_unselected_branch_preflight(self):
        paths = [
            [{**GATE, "next": "gate"}],
            [dict(kind="agent", id="a")],
            [{**GATE, "bind_bot": "reviewer"}, tally()[1]],
            [dict(id="out", kind="output", **{"from": "$unknown.out"})],
            [{**tally()[0], "params": {"ballots": "literal"}}, tally()[1]],
            [{**tally()[0], "next": ["a", "b"]}, tally()[1]],
        ]
        cond = dict(id="gate", kind="condition", op="empty", value=False, on="$trigger.input.ballots",
                    yes="s1", no="end")
        for steps in [*paths, [cond, *tally()]]:
            with self.assertRaises(ApiError):
                Plan(steps)
        key = self.save([{**cond, "no": "other"}, *tally(), {"id": "other", "kind": "output", "from": "$trigger.input"}])
        with self.assertRaises(ApiError):
            self.start(key, {"ballots": []})
        self.assertFalse(self.paths.listing({})["runs"])
        self.enable()
        empty = self.await_run(self.start(key, {"ballots": []}))
        self.assertEqual([s["step_id"] for s in empty["steps"]], ["gate", "other"])
        self.assertEqual(self.await_run(self.start(key, req="full"))["result"], RANK)
        with self.assertRaises(ApiError):
            self.start(key, {"ballots": [3]}, "invalid")

    def test_reason_receives_only_typed_arguments_and_does_not_replay(self):
        self.enable()
        steps = [dict(id="t", kind="trigger"), tally()[0],
                 dict(id="r", kind="reason", task="选择第一名", input={"data": "$s1.out.ranked"},
                      out_schema={"type": "string"}), GATE, {"id": "out", "kind": "output", "from": "$r.out"}]
        key = self.save(steps)
        with patch.object(self.models, "_complete", side_effect=[{"content": "123"}, {"content": '"B"'}]) as model, \
                patch("plugin_runtime.execute", wraps=plugin_runtime.execute) as invoke:
            rid = self.start(key, {**SAMPLE, "secret": "不得传入"})
            failed = self.await_run(rid, "failed")
            self.assertEqual(failed["steps"][-1]["step_id"], "r")
            self.assertTrue(failed["steps"][-1]["nondeterministic"])
            self.paths.save(dict(id=key, revision=1, bind_bot="reviewer", title="new", steps=tally()))
            self.paths.action(rid, "retry", {})
            self.await_run(rid, "approval")
            self.assertEqual(invoke.call_count, 1)
            self.assertEqual(model.call_count, 2)
            for call in model.call_args_list:
                self.assertNotIn("tools", call.kwargs)
                messages = call.args[1]
                self.assertEqual(json.loads(messages[1]["content"])["input"], {"data": RANK})
                self.assertNotIn("不得传入", str(messages))
                self.assertNotIn("聊天身份", str(messages))
        self.paths = Workspace(self.ws.database, self.models).paths
        self.paths.recover()
        with self.assertRaises(ApiError):
            self.paths.action(rid, "decision", dict(step_id="wrong", approved=True))
        self.paths.action(rid, "decision", dict(step_id="gate", approved=True))
        run = self.await_run(rid)
        self.assertEqual(run["result"], "B")
        self.assertEqual(run["bind_bot"], "planner")
        self.assertEqual(run["steps"][2]["attempt"], 2)
        self.assertEqual(len(run["steps"]), 5)
        self.assertTrue(all(len(s["params_hash"]) == 64 for s in run["steps"]))

    def test_preflight_rejects_invalid_nested_fields_before_first_step(self):
        self.enable()
        self.enable("format-note", "1.0.0")
        for ref in ("$s1.out.ranked", "$s1.out.ranked.x", "$s1.out.ranked.0.unknown"):
            key = self.save([tally()[0], dict(id="note", kind="tool", tool="format-note", params={"text": ref}),
                             {"id": "out", "kind": "output", "from": "$note.out"}])
            with self.assertRaises(ApiError):
                self.start(key)
        self.assertFalse(self.paths.listing({})["runs"])

    def test_reason_deadline_abandons_delayed_model_and_records_no_answer(self):
        release = Event()
        key = self.save([dict(id="r", kind="reason", task="仅返回数字", input={}, timeout_ms=150,
                              out_schema={"type": "integer"}), {"id": "out", "kind": "output", "from": "$r.out"}])
        with patch.object(self.models, "review_once", side_effect=lambda *args: release.wait(8) and "1"):
            try:
                rid = self.start(key, {})
                run = self.await_run(rid, "failed")
                self.assertIn("超时", run["error"])
                self.assertIsNone(run["result"])
                self.assertFalse(self.paths.turns)
            finally:
                release.set()

    def test_recovery_preserves_only_committed_prefix(self):
        self.enable()
        key = self.save([tally()[0], GATE, tally()[1]])
        rid = self.start(key)
        first = self.await_run(rid, "approval")
        with patch.object(self.paths, "launch"):
            self.paths.action(rid, "decision", {"step_id": "gate", "approved": True})
        self.paths = Workspace(self.ws.database, self.models).paths
        self.assertEqual(self.paths.get(rid, {})["run"]["status"], "running")
        self.paths.recover()
        with patch("plugin_runtime.execute") as invoke:
            self.paths.action(rid, "retry", {})
            run = self.await_run(rid)
            invoke.assert_not_called()
        self.assertEqual(first["steps"][0], run["steps"][0])
        self.assertEqual(run["result"], RANK)

    def test_revoke_while_awaiting_approval_and_changed_config(self):
        self.enable()
        key = self.save([GATE, *tally()])
        rid = self.start(key)
        self.await_run(rid, "approval")
        self.enable(ver="1.2.0")
        self.paths.action(rid, "decision", {"step_id": "gate", "approved": True})
        self.assertIn("版本", self.await_run(rid, "failed")["error"])
        next_run = self.start(key, req="second")
        self.await_run(next_run, "approval")
        self.ws.revoke_module("workflows")
        self.ws.grant_module("workflows", {"approved": True})
        self.await_run(next_run, "stopped")
        with self.assertRaises(ApiError):
            self.paths.action(next_run, "decision", {"step_id": "gate", "approved": True})

    def test_version_lock_fallback_warnings_and_history(self):
        self.enable(ver="1.2.0")
        key = self.save(tally())
        old = self.await_run(self.start(key))
        self.assertTrue(old["warnings"])
        self.assertEqual(old["result"], RANK[::-1])
        pinned = self.save(tally("@1.3.0"))
        with self.assertRaises(ApiError):
            self.start(pinned)
        self.enable()
        with patch("plugin_runtime.execute", side_effect=ApiError("bad package")):
            rid = self.start(key, req="fail")
            failed = self.await_run(rid, "failed")
        self.assertEqual(failed["versions"]["s1"]["version"], "1.3.0")
        self.assertTrue(failed["warnings"])
        grant = self.plugins.view()["grants"][0]
        self.assertEqual(grant["version"], "1.2.0")
        self.assertTrue(grant["warning"])
        with self.assertRaises(ApiError):
            self.paths.action(rid, "retry", {})
        self.assertEqual(self.await_run(self.start(key, req="after"))["result"], RANK[::-1])
        self.assertEqual(old["versions"]["s1"]["version"], "1.2.0")

    def test_revoke_and_reject_are_not_bypassed(self):
        self.enable()
        key = self.save([GATE, *tally()])
        one = self.start(key)
        self.await_run(one, "approval")
        self.paths.action(one, "decision", {"step_id": "gate", "approved": False})
        self.await_run(one, "rejected")
        with self.assertRaises(ApiError):
            self.paths.action(one, "retry", {})
        two = self.start(key, req="approve")
        self.await_run(two, "approval")
        self.plugins.configure(dict(name="vote-tally", enabled=False, bot_id="planner"))
        self.paths.action(two, "decision", {"step_id": "gate", "approved": True})
        self.assertIn("未启用", self.await_run(two, "failed")["error"])
        self.ws.revoke_module("workflows")
        with self.assertRaises(ApiError):
            self.paths.listing({})

    def test_explicit_file_storage_is_bot_scoped_and_commits_once(self):
        for bot in ("planner", "reviewer"):
            self.enable("read-note", "1.0.0", bot)
        self.enable("store-note", "1.0.0")
        store = dict(id="s", kind="tool", tool="store-note", params={"text": "$trigger.input.note"})
        read = [dict(id="r", kind="tool", tool="read-note", params={}),
                {"id": "end", "kind": "output", "from": "$r.out.text"}]
        self.assertEqual(self.await_run(self.start(self.save([store, *read]), {"note": "abc"}))["result"], "abc")
        self.assertEqual(self.await_run(self.start(self.save(read)))["result"], "abc")
        other = self.await_run(self.start(self.save(read, "reviewer")), "failed")
        self.assertIn("没有该文件", other["error"])

    def test_research_notes_is_one_package_with_four_independent_actions(self):
        self.assertEqual({item["name"] for item in self.plugins.view()["plugins"]},
                         {"research-notes", "vote-tally", "web-research"})
        self.enable("read-note", "1.0.0", "reviewer")
        self.enable("research-notes", "1.0.0")
        self.assertIn("read-note", {item["name"] for item in self.plugins.view()["plugins"]})
        steps = [
            {"id": "formatted", "kind": "tool", "tool": "research-notes@1.0.0/format",
             "params": {"text": "$trigger.input.note"}},
            {"id": "saved", "kind": "tool", "tool": "research-notes/write",
             "params": {"text": "$formatted.out.text"}},
            {"id": "loaded", "kind": "tool", "tool": "research-notes/read", "params": {}},
            {"id": "tags", "kind": "tool", "tool": "research-notes/extract-tags",
             "params": {"text": "$loaded.out.text"}},
            {"id": "end", "kind": "output", "from": "$tags.out.tags"},
        ]
        run = self.await_run(self.start(self.save(steps), {"note": "记录 #实验"}))
        self.assertEqual(run["result"], ["实验"])
        self.assertEqual([step["action"] for step in run["steps"] if step["kind"] == "tool"],
                         ["format", "write", "read", "extract-tags"])
        with self.ws.transaction() as db:
            self.assertEqual(self.plugins.resolve(db, "planner", "research-notes", "", "read")[0]["permissions"],
                             ["file:read:notes"])
            for action in ("", "unknown"):
                with self.assertRaises(ApiError):
                    self.plugins.resolve(db, "planner", "research-notes", "", action)
            with self.assertRaises(ApiError):
                self.plugins.resolve(db, "reviewer", "research-notes", "", "write")

    def test_stop_never_commits_late_writes(self):
        self.enable("store-note", "1.0.0")
        key = self.save([dict(id="s", kind="tool", tool="store-note", params={"text": "$trigger.input"}),
                         {"id": "end", "kind": "output", "from": "$s.out"}])
        entered, resume, workers = Event(), Event(), []

        def hold(*args):
            workers.append(current_thread())
            entered.set()
            resume.wait(10)
            return {"saved": True}, {"notes/current.txt": "late"}

        with patch("plugin_runtime.execute", side_effect=hold):
            rid = self.start(key, "test")
            try:
                self.assertTrue(entered.wait(10))
                self.paths.action(rid, "stop", {})
            finally:
                resume.set()
            # Wait for the commit guard and SQLite close, not just the plugin return.
            workers[0].join(10)
            self.assertFalse(workers[0].is_alive())
        self.await_run(rid, "stopped")
        with self.ws.transaction() as db:
            self.assertFalse(db.execute("SELECT * FROM plugin_files").fetchall())

    def test_retry_and_restart_checkpoint(self):
        self.enable()
        steps = tally()
        steps[0]["retry"] = {"max": 1, "backoff": "exp"}
        key = self.save(steps)
        with patch("plugin_runtime.execute", side_effect=[ApiError("temporary"), ({"ranked": RANK}, {})]):
            run = self.await_run(self.start(key))
        self.assertEqual(run["steps"][0]["attempt"], 2)
        with patch.object(self.paths, "launch"):
            rid = self.start(key, req="interrupted")
        self.paths = Workspace(self.ws.database, self.models).paths
        self.paths.recover()
        self.await_run(rid, "failed")
        self.paths.action(rid, "retry", {})
        self.assertEqual(self.await_run(rid)["result"], RANK)

    def test_tools_are_bot_scoped_and_no_model_approval(self):
        self.enable()
        first = self.save(tally())
        other = self.save(tally(), "reviewer")
        def call(name, **params):
            return self.ws.execute_agent_tool("planner", {"tool": name, "arguments": params})["result"]
        listed = call("paths_list")
        self.assertEqual([p["id"] for p in listed["paths"]], [first])
        self.assertEqual(listed["plugins"][0]["name"], "vote-tally")
        with self.assertRaises(ApiError):
            call("paths_run", path_id=other, request_id="bot", revision=1, input=SAMPLE)
        run = call("paths_run", path_id=first, request_id="bot", revision=1, input=SAMPLE)["run"]
        self.await_run(run["id"])
        self.assertEqual(call("paths_status", run_id=run["id"])["run"]["result"], RANK)
        with self.assertRaises(ApiError):
            call("paths_decision", run_id=run["id"], approved=True)

    def test_git_pinned_download_and_corruption(self):
        if not shutil.which("git"):
            self.skipTest("local git needed")
        root = self.root / "fixtures"
        root.mkdir()
        def git(*args):
            return subprocess.check_output(["git", "-c", "user.name=test", "-c", "user.email=test@example.invalid",
                                            "-c", "commit.gpgsign=false", "-C", str(root), *args]).decode().strip()
        git("init", "-q", "-b", "main")
        file = root / "plugins" / "vote-tally" / "1.3.0" / "plugin.json"
        file.parent.mkdir(parents=True)
        file.write_bytes((BUNDLED / file.relative_to(root)).read_bytes())
        (root / ".gitattributes").write_text("*.json text eol=lf\n")
        git("add", ".")
        git("commit", "-qm", "package")
        doc = json.loads((BUNDLED/"manifest.json").read_bytes())
        p = next(item for item in doc["plugins"] if item["name"] == "vote-tally")
        p["versions"] = [dict(p["versions"][-1], commit=git("rev-parse", "HEAD"))]
        doc["plugins"] = [p]
        (root/"manifest.json").write_text(json.dumps(doc))
        file.write_bytes(b"not pinned")
        git("add", ".")
        git("commit", "-qm", "catalog")
        (self.root/"plugin-source.json").write_text(json.dumps({"path": str(root)}))
        self.plugins.refresh(True)
        self.enable()
        with self.ws.transaction(True) as db:
            db.execute("UPDATE plugin_blobs SET raw=?", (b"modified",))
        with self.assertRaises(ApiError):
            self.start(self.save(tally()))
        self.plugins.install(dict(name="vote-tally", version="1.3.0"))
        self.assertEqual(self.await_run(self.start(self.save(tally())))["result"], RANK)


    def test_web_research_is_one_package_with_search_and_fetch_actions(self):
        self.enable("web-research", "1.0.0")
        with self.ws.transaction() as db:
            self.assertEqual(self.plugins.resolve(db, "planner", "web-research", "", "search")[0]["permissions"], ["web:search"])
            self.assertEqual(self.plugins.resolve(db, "planner", "web-research", "", "fetch")[0]["permissions"], ["web:fetch"])
        steps = [
            {"id": "search", "kind": "tool", "tool": "web-research@1.0.0/search",
             "params": {"query": "$trigger.input.query"}},
            {"id": "fetch", "kind": "tool", "tool": "web-research/fetch",
             "params": {"url": "$trigger.input.url"}},
            {"id": "end", "kind": "output", "from": "$fetch.out.content"},
        ]
        key = self.save(steps)
        calls = []
        def fake_web_call(fn, args, **kwargs):
            calls.append((fn, args))
            if fn == "web_fetch":
                return {"url": args["url"], "source": "direct_https",
                        "content": f"{fn}:{next(iter(args.values()))}", "truncated": False}
            return {"content": f"{fn}:{next(iter(args.values()))}", "truncated": False}
        with patch("web_search.call", side_effect=fake_web_call):
            run = self.await_run(self.start(key, {"query": "sqlite wal", "url": "https://example.com/doc"}))
        self.assertEqual(calls, [("web_search", {"query": "sqlite wal"}), ("web_fetch", {"url": "https://example.com/doc"})])
        self.assertEqual(run["result"], "web_fetch:https://example.com/doc")
        self.assertEqual([step["action"] for step in run["steps"] if step["kind"] == "tool"], ["search", "fetch"])

    def test_web_plugin_actions_are_visible_to_workflow_bots(self):
        self.enable("web-research", "1.0.0")
        listed = self.ws.execute_agent_tool("planner", {"tool": "paths_list", "arguments": {}})["result"]
        plugin = next(item for item in listed["plugins"] if item["name"] == "web-research")
        self.assertEqual(plugin["actions"]["search"]["tool"], "web-research@1.0.0/search")
        self.assertEqual(plugin["actions"]["fetch"]["tool"], "web-research@1.0.0/fetch")
        self.assertEqual(plugin["actions"]["search"]["input"]["required"], ["query"])
        self.assertEqual(plugin["actions"]["fetch"]["input"]["required"], ["url"])

    def test_web_plugin_is_fail_closed_without_gateway_key(self):
        self.enable("web-research", "1.0.0")
        key = self.save([
            {"id": "search", "kind": "tool", "tool": "web-research/search", "params": {"query": "$trigger.input.query"}},
            {"id": "end", "kind": "output", "from": "$search.out.content"},
        ])
        with patch("web_search.gateway_key", return_value=None):
            run = self.await_run(self.start(key, {"query": "test"}), status="failed")
        self.assertIn("网页搜索网关 Key", run["error"])


    def test_web_plugin_contract_rejects_unlisted_permissions_and_bad_step_shape(self):
        self.plugins.refresh(True)
        meta = dict(self.plugins.index["web-research"]["versions"]["1.0.0"])
        raw = (BUNDLED / "plugins/web-research/1.0.0/plugin.json").read_text(encoding="utf-8")
        plugin = json.loads(raw)
        plugin["actions"]["search"]["permissions"] = ["web:fetch"]
        with self.assertRaises(ApiError):
            check_plugin(plugin, meta)
        plugin = json.loads(raw)
        plugin["actions"]["search"]["steps"][0]["in"] = {"query": "literal"}
        with self.assertRaises(ApiError):
            check_plugin(plugin, meta)
        plugin = json.loads(raw)
        plugin["actions"]["search"]["steps"][0]["op"] = "http"
        with self.assertRaises(ApiError):
            check_plugin(plugin, meta)


class PrimitiveTests(unittest.TestCase):
    def test_bundles_and_limits(self):
        source = Source(BUNDLED)
        for item in source.catalog().values():
            for m in item["versions"].values():
                source.download(m)
        for name, inp, out in (("extract-tags", {"text": "#Hi #测试"}, {"tags": ["Hi", "测试"]}),
                               ("format-note", {"text": "OK"}, {"text": "研究笔记\nOK"})):
            meta = source.catalog()[name]["versions"]["1.0.0"]
            plugin = json.loads(source.download(meta))
            self.assertEqual(plugin_runtime.execute(meta, plugin, inp, 5000, None, lambda: None), (out, {}))
        with self.assertRaises(ApiError):
            plugin_runtime.isolated("regex", "search", {"pattern": "(a+)+$", "text": "a"*300+"b"}, [], 0.1)
        with self.assertRaises(ValueError):
            plugin_worker.fetch("https://127.0.0.1/", ["http:127.0.0.1"], 1)
        with self.assertRaises(ValueError):
            plugin_worker.fetch("https://unlisted.test", [], 1)

    def test_code_is_fail_closed_and_no_extra_ops(self):
        m = Source(BUNDLED).catalog()["format-note"]["versions"]["1.0.0"]
        plugin = json.loads(Source(BUNDLED).download(m))
        plugin["steps"][0]["op"] = "python"
        with self.assertRaises(ApiError):
            check_plugin(plugin, m)
        with patch.dict(os.environ, {"IM_PLUGIN_IMAGE_PY": ""}), patch("subprocess.Popen") as process:
            with self.assertRaises(ApiError):
                plugin_runtime.sandbox_code({"language": "py", "source": "print(1)"}, {}, 1)
            process.assert_not_called()

    def test_local_python_runtime_blocks_import_and_file_write(self):
        with patch.dict(os.environ, {"IM_PLUGIN_PYTHON_RUNTIME": "local"}), patch("plugin_runtime.docker_image", return_value=None):
            good = plugin_runtime.sandbox_python_node(
                {"code": "import json\nprint(json.dumps({'ok': True}))\n", "imports_allow": ["json"], "timeout_ms": 5000, "memory_limit": 64},
                {"input": {}, "trigger": {}, "run": {}, "config": {}}, 5000, "")
            self.assertEqual(good, {"ok": True})
            with self.assertRaises(ApiError):
                plugin_runtime.sandbox_python_node(
                    {"code": "import socket\nprint('{}')\n", "imports_allow": ["json"], "timeout_ms": 5000, "memory_limit": 64},
                    {"input": {}, "trigger": {}, "run": {}, "config": {}}, 5000, "")
            with self.assertRaises(ApiError):
                plugin_runtime.sandbox_python_node(
                    {"code": "open('escape.txt', 'w').write('x')\nprint('{}')\n", "imports_allow": ["json"], "timeout_ms": 5000, "memory_limit": 64},
                    {"input": {}, "trigger": {}, "run": {}, "config": {}}, 5000, "")

    def test_file_boundary_and_network_response(self):
        m = Source(BUNDLED).catalog()["read-note"]["versions"]["1.0.0"]
        plugin = json.loads(Source(BUNDLED).download(m))
        for path in ("notes2/x", "../notes/x", "D:/data", "/notes/private", "notes/../x"):
            plugin["steps"][0]["in"]["path"] = path
            with self.assertRaises(ApiError):
                plugin_runtime.execute(m, plugin, {}, 5000, None, lambda: None)
        with patch("plugin_worker.socket.getaddrinfo", return_value=[(0, 0, 0, "", ("93.184.216.34", 443))]), \
                patch("plugin_worker.http.client.HTTPSConnection") as http:
            reply = http.return_value.getresponse.return_value
            reply.status = 200
            reply.read.return_value = b"ok"
            self.assertEqual(plugin_worker.fetch("https://example.com/", ["http:example.com"], 2)["text"], "ok")
            reply.status = 302
            with self.assertRaises(ValueError):
                plugin_worker.fetch("https://example.com/", ["http:example.com"], 2)
            self.assertEqual(http.return_value.request.call_count, 2)
