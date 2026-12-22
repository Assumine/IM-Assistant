"""Single-Bot execution paths. Only reason calls a model; approvals are user-only."""
import json
import operator
from threading import BoundedSemaphore, Lock, Thread, Timer
from time import sleep, time_ns
from uuid import uuid4

import plugin_runtime
import web_search
from api_fields import ApiError, boolean, find, text_field
from models import ChatTurn, ModelError, ModelInterrupted, provider_tag
from plugin_catalog import Catalog
from plugin_spec import (Plan, bounded, check_wiring, digest, encode, fields, mapped, reference, require,
                         validate, python_code_sha256)

SUMMARY = ("id", "path_id", "title", "bind_bot", "status", "started_at", "updated_at", "error", "warnings", "request_id")
ACTIVE = ("running", "approval")
ROUTES = [
    ("GET", r"/api/plugins", "catalog"),
    ("POST", r"/api/plugins/(install|refresh|configure)", "change"),
    ("GET", r"/api/paths", "listing"),
    ("POST", r"/api/paths", "save"),
    ("DELETE", r"/api/paths/([\w-]+)", "delete"),
    ("POST", r"/api/paths/([\w-]+)/(preflight|runs)", "start"),
    ("GET", r"/api/paths/([\w-]+)/runs", "runs"),
    ("GET", r"/api/path-runs/([\w-]+)", "get"),
    ("POST", r"/api/path-runs/([\w-]+)/(retry|decision|stop)", "action"),
]


def now():
    return time_ns() // 1_000_000


def compare(op, left, right):
    if op == "empty":
        return (left is None or isinstance(left, (str, list, dict)) and len(left) == 0) == right
    if op in ("eq", "ne"):
        equal = left == right if type(left) in (int, float) and type(right) in (int, float) else encode(left) == encode(right)
        return equal if op == "eq" else not equal
    try:
        if op == "contains":
            require(isinstance(left, (dict, list, str)), "contains 需要对象、列表或字符串")
            return right in left
        require(type(left) in (int, float) and type(right) in (int, float) or
                isinstance(left, str) and isinstance(right, str), "比较值类型不匹配")
        return {"gt": operator.gt, "gte": operator.ge, "lt": operator.lt, "lte": operator.le}[op](left, right)
    except TypeError as exc:
        raise ApiError("条件值不匹配") from exc


def checked_revision(payload, path):
    require(type(payload.get("revision")) is int and payload["revision"] == path["revision"],
            "路径已更新，请刷新后重试", 409)


def load(db, table, key):
    row = db.execute("SELECT payload FROM " + table + " WHERE id=?", (key,)).fetchone()
    require(row, "找不到运行记录或路径", 404)
    return json.loads(row[0])


def summary(run):
    return {key: run[key] for key in SUMMARY}


def persist(db, run):
    run["updated_at"] = now()
    db.execute("""UPDATE path_runs SET status=?,summary=?,payload=? WHERE id=?""",
               (run["status"], encode(summary(run)), encode(run), run["id"]))


def receipt(run):
    view = {k: v for k, v in run.items() if not k.startswith("_")}
    if run["status"] == "running":
        # Polls only need progress. A settled response includes the typed inputs and outputs.
        view.pop("input", None)
        view["steps"] = [{k: v for k, v in step.items() if k != "output"} for step in run["steps"]]
    else:
        snapshot = run.get("_path")
        if isinstance(snapshot, dict):
            view["path"] = {k: v for k, v in snapshot.items() if not k.startswith("_")}
    return {"run": view}


def stop(run, message, status="failed"):
    run.update(status=status, error=message)
    if run["steps"] and run["steps"][-1]["status"] in ACTIVE:
        step = run["steps"][-1]
        step.update(status=status, error=message, elapsed_ms=max(0, now()-step["started_at"]))


class Paths:
    def __init__(self, ws, db):
        self.ws = ws
        self.plugins = Catalog(ws, db)
        self.slots = BoundedSemaphore(8)
        self.turns = {}
        self.lock = Lock()
        db.execute("CREATE TABLE IF NOT EXISTS paths(id TEXT PRIMARY KEY,payload TEXT NOT NULL)")
        db.execute("""CREATE TABLE IF NOT EXISTS path_runs(
            id TEXT PRIMARY KEY,path_id TEXT NOT NULL,request_id TEXT NOT NULL,fingerprint TEXT NOT NULL,
            status TEXT NOT NULL,summary TEXT NOT NULL,payload TEXT NOT NULL,UNIQUE(path_id,request_id))""")
        db.execute("CREATE INDEX IF NOT EXISTS path_status ON path_runs(status)")

    def recover(self):
        # Called only by the host that successfully acquired the listening port.
        # Merely opening the workspace for inspection must not interrupt live runs.
        with self.ws.transaction(True) as db:
            for raw, in db.execute("SELECT payload FROM path_runs WHERE status='running'").fetchall():
                run = json.loads(raw)
                stop(run, "服务已重启，可从最近检查点重试")
                persist(db, run)

    def context(self, db, bot_id=None, actor=None):
        data = self.ws.read_workspace(db)
        self.ws.require_module_grant(data, "workflows")
        if actor:
            require(bot_id is None or bot_id == actor, "只能访问自己绑定的路径", 403)
            self.ws.require_capability(find(data["bots"], actor, "Bot"), "workflows.manage")
        if bot_id:
            return find(data["bots"], bot_id, "Bot")

    def cancel(self, db, bot_id=None):
        for raw, in db.execute("SELECT payload FROM path_runs WHERE status IN ('running','approval')").fetchall():
            run = json.loads(raw)
            if not bot_id or run["bind_bot"] == bot_id:
                stop(run, "工作流授权已撤销或 Bot 已删除", "stopped")
                persist(db, run)
                self.interrupt(run["id"])
        if bot_id:
            for table in ("plugin_grants", "plugin_files"):
                db.execute("DELETE FROM " + table + " WHERE bot=?", (bot_id,))
            db.execute("DELETE FROM paths WHERE json_extract(payload,'$.bind_bot')=?", (bot_id,))

    def catalog(self, payload):
        return self.plugins.view()

    def interrupt(self, key):
        with self.lock:
            turn = self.turns.get(key)
            if turn:
                turn.stop()

    def bot_tool_call(self, bot_id, tool_name, params):
        with self.ws.transaction() as db:
            data = self.ws.read_workspace(db)
            find(data["bots"], bot_id, "Bot")
            name, version, action, meta, definition = self.plugins.resolve_tool(db, bot_id, tool_name)

        def read_file(path):
            with self.ws.transaction() as db:
                row = db.execute("SELECT content FROM plugin_files WHERE bot=? AND path=?", (bot_id, path)).fetchone()
                require(row, "当前 Bot 空间没有该文件", 404)
                return row[0]

        def guard():
            turn = ChatTurn.current.get()
            if turn:
                turn.check()

        def web_call(fn, args):
            tool = {"search": "web_search", "fetch": "web_fetch"}.get(fn)
            require(tool, "未知网页能力", 400)
            return web_search.call(tool, args, secret=web_search.gateway_key(self.ws.models))

        output, writes = plugin_runtime.execute(
            meta, definition, params, meta.get("timeout_ms", 30000), read_file, guard, web_call=web_call)
        if writes:
            with self.ws.transaction(True) as db:
                for path, content in writes.items():
                    db.execute("INSERT OR REPLACE INTO plugin_files VALUES(?,?,?)", (bot_id, path, content))
        return output

    def bot_call(self, actor, tool, args):
        if tool == "paths_list":
            result = self.listing({}, actor=actor)
            result["plugins"] = []
            with self.ws.transaction() as db:
                for name, in db.execute("SELECT name FROM plugin_grants WHERE bot=?", (actor,)):
                    if self.plugins.grant(db, actor, name)["enabled"]:
                        meta, plugin = self.plugins.enabled_package(db, actor, name, "")
                        if "actions" in plugin:
                            actions = {action: {"tool": f"{name}@{meta['version']}/{action}",
                                                "input": spec["input"], "output": spec["output"]}
                                       for action, spec in plugin["actions"].items()}
                            result["plugins"].append({"name": name, "version": meta["version"], "actions": actions})
                        else:
                            result["plugins"].append({"name": name, "version": meta["version"],
                                                      "input": plugin["input"], "output": plugin["output"]})
            return result
        if tool == "paths_status":
            return self.get(text_field(args.get("run_id"), "运行", 150), {}, actor=actor)
        fields(args, {"path_id", "revision", "request_id", "input"}, {"path_id", "revision", "request_id", "input"})
        path_id = text_field(args["path_id"], "路径", 150)
        result = self.start(path_id, "runs", {k: v for k, v in args.items() if k != "path_id"}, actor=actor)
        return {"run": summary(result["run"])}

    def change(self, action, payload):
        if action == "refresh":
            self.plugins.refresh(True)
        elif action == "install":
            self.plugins.install(payload)
        else:
            self.plugins.configure(payload)
        return self.plugins.view()

    def listing(self, payload, *, actor=None):
        with self.ws.transaction() as db:
            self.context(db, actor=actor)
            paths = [json.loads(r[0]) for r in db.execute("SELECT payload FROM paths ORDER BY rowid DESC")]
            if actor:
                return {"paths": [p for p in paths if p["bind_bot"] == actor]}
            runs = [json.loads(r[0]) for r in db.execute("SELECT summary FROM path_runs ORDER BY rowid DESC LIMIT 100")]
            return {"paths": paths, "runs": runs}

    def save(self, payload):
        fields(payload, {"id", "revision", "title", "bind_bot", "steps"}, {"title", "bind_bot", "steps"})
        title = text_field(payload["title"], "路径名称", 120)
        bot = text_field(payload["bind_bot"], "绑定 Bot", 150)
        steps = bounded(payload["steps"], 90000)
        Plan(steps)
        with self.ws.transaction(True) as db:
            self.context(db, bot)
            key, revision = uuid4().hex, 1
            if "id" in payload:
                key = text_field(payload["id"], "路径", 150)
                prior = load(db, "paths", key)
                checked_revision(payload, prior)
                revision = prior["revision"] + 1
            path = dict(id=key, revision=revision, title=title, bind_bot=bot, steps=steps, updated_at=now())
            db.execute("INSERT OR REPLACE INTO paths VALUES(?,?)", (key, encode(path)))
        return {"path": path}

    def delete(self, key, payload):
        with self.ws.transaction(True) as db:
            self.context(db)
            require(not db.execute("SELECT 1 FROM path_runs WHERE path_id=? AND status IN ('running','approval')",
                                   (key,)).fetchone(), "请先停止运行", 409)
            require(db.execute("DELETE FROM paths WHERE id=?", (key,)).rowcount, "路径不存在", 404)
        return {"ok": True}

    def runs(self, key, payload):
        with self.ws.transaction() as db:
            self.context(db)
            found = db.execute("SELECT 1 FROM paths WHERE id=?", (key,)).fetchone() or db.execute(
                "SELECT 1 FROM path_runs WHERE path_id=? LIMIT 1", (key,)).fetchone()
            require(found, "路径不存在", 404)
            rows = [json.loads(row[0]) for row in db.execute(
                "SELECT summary FROM path_runs WHERE path_id=? ORDER BY rowid DESC", (key,))]
        return {"runs": rows}

    def get(self, key, payload, *, actor=None):
        with self.ws.transaction() as db:
            run = load(db, "path_runs", key)
            self.context(db, run["bind_bot"], actor)
            if actor:
                require(run.get("_actor") == actor, "只能查询本人启动的运行", 403)
                return {"run": {**summary(run), "result": run["result"]}}
            return receipt(run)

    def preflight(self, db, path, bot, value):
        plan = Plan(path["steps"])
        versions, warnings, model = {}, [], None
        sources, inputs = {}, {}
        ctx = {"trigger": {"input": value}}
        first = plan.nodes[plan.start]
        if first["kind"] == "trigger" and "input_schema" in first:
            validate(value, first["input_schema"])
        for key, node in plan.nodes.items():
            sources[key] = {"type": "boolean"} if node["kind"] in ("condition", "approval") else {}
            if node["kind"] == "trigger":
                sources[key] = node.get("input_schema", {})
            if node["kind"] == "reason":
                sources[key] = node["out_schema"]
            if node["kind"] == "python":
                sources[key] = node["output_schema"]
            if key in plan.tools:
                meta, plugin = self.plugins.resolve(db, bot["id"], *plan.tools[key])
                versions[key] = meta
                sources[key], inputs[key] = plugin["output"], plugin["input"]
                if meta["deprecated"]:
                    warnings.append(f"{key} 使用已弃用的 {meta['name']}@{meta['version']}")
                if all(reference(r)[0] == "trigger" for r in plan.refs[key]):
                    validate(mapped(node["params"], ctx), plugin["input"], key)
            if node["kind"] == "reason" and model is None:
                info = next((m for m in self.ws.models.public()
                             if not m.get("demo") and m["id"] == bot.get("model_id")), None)
                require(info, "reason 节点需要绑定有效的模型", 409)
                model = dict(id=info["id"], model=info["model"], tag=provider_tag(info))
        for key, node in plan.nodes.items():
            check_wiring(node, inputs.get(key, {}), sources, ctx)
        return versions, warnings, model

    def start(self, key, mode, payload, *, actor=None):
        fields(payload, {"request_id", "revision", "input"})
        value = bounded(payload.get("input", {}))
        request = text_field(payload.get("request_id"), "请求编号", 150) if mode == "runs" else None
        fp = digest([payload.get("revision"), value, actor])
        with self.ws.transaction(write=bool(request)) as db:
            if request:
                row = db.execute("SELECT fingerprint,payload FROM path_runs WHERE path_id=? AND request_id=?",
                                 (key, request)).fetchone()
                if row:
                    prior = json.loads(row[1])
                    self.context(db, prior["bind_bot"], actor)
                    require(row[0] == fp, "同一请求编号不能更换输入、版本或发起人", 409)
                    return receipt(prior)
            path = load(db, "paths", key)
            bot = self.context(db, path["bind_bot"], actor)
            checked_revision(payload, path)
            versions, warnings, model = self.preflight(db, path, bot, value)
            if not request:
                return dict(ok=True, warnings=warnings, versions=versions)
            stamp = now()
            run = dict(id=uuid4().hex, path_id=key, title=path["title"], bind_bot=bot["id"], status="running",
                       started_at=stamp, updated_at=stamp, error=None, warnings=warnings, request_id=request,
                       revision=path["revision"], input=value, result=None, versions=versions, steps=[], model=model,
                       _path=path, _actor=actor, _cursor=path["steps"][0]["id"], _token=uuid4().hex)
            db.execute("INSERT INTO path_runs VALUES(?,?,?,?,?,?,?)",
                       (run["id"], key, request, fp, "running", encode(summary(run)), encode(run)))
        self.launch(run)
        return receipt(run)

    def guard(self, db, run, node):
        bot = self.context(db, run["bind_bot"], run["_actor"])
        if node["kind"] == "tool":
            key = node["id"]
            old = run["versions"][key]
            meta, plugin = self.plugins.resolve(db, bot["id"], old["name"], old["version"], old.get("action", ""))
            require(meta["sha256"] == old["sha256"], "运行快照与插件不一致", 409)
            return plugin
        if node["kind"] == "reason":
            model = run["model"]
            require(bot["model_id"] == model["id"] and self.ws.models.matches_provider(model["id"], model["tag"]),
                    "绑定模型已变更，请重新运行", 409)
        if node["kind"] == "python":
            require(node.get("code_sha256", python_code_sha256(node["code"])) == python_code_sha256(node["code"]),
                    "Python 节点源码与契约 hash 不一致", 409)

    def action(self, key, action, payload):
        with self.ws.transaction(True) as db:
            run = load(db, "path_runs", key)
            self.context(db)
            plan = Plan(run["_path"]["steps"])
            if action == "stop":
                require(run["status"] in ACTIVE, "运行已结束", 409)
                stop(run, "用户已停止", "stopped")
                self.interrupt(key)
            elif action == "decision":
                require(run["status"] == "approval" and payload.get("step_id") == run["_cursor"], "审批步骤已变化", 409)
                if not boolean(payload.get("approved"), "审批"):
                    stop(run, "审批未通过", "rejected")
                else:
                    self.finish(run, plan, True)
            else:
                require(run["status"] == "failed", "仅可重试失败的运行", 409)
                # A retry keeps its snapshot. Do not rebind or replay a successful prefix.
                done = {s["step_id"] for s in run["steps"] if s["status"] == "done"}
                for step_id, node in plan.nodes.items():
                    if step_id not in done:
                        self.guard(db, run, node)
                run.update(status="running", error=None)
            run["_token"] = uuid4().hex
            persist(db, run)
        if run["status"] == "running":
            self.launch(run)
        return receipt(run)

    def launch(self, run):
        args = (run["id"], run["_token"])
        if self.slots.acquire(blocking=False):
            try:
                Thread(target=self.drive, args=args, name="plugin-path", daemon=True).start()
                return
            except RuntimeError:
                self.slots.release()
        self.fail(*args, "运行器忙，请重试")

    @staticmethod
    def live(db, key, token):
        run = load(db, "path_runs", key)
        require(run["status"] == "running" and run["_token"] == token, "运行已停止", 409)
        return run

    def fail(self, key, token, message):
        with self.ws.transaction(True) as db:
            run = load(db, "path_runs", key)
            if run["status"] == "running" and run["_token"] == token:
                stop(run, message)
                persist(db, run)

    @staticmethod
    def arguments(run, node):
        ctx = {"trigger": {"input": run["input"]}}
        ctx.update({s["step_id"]: {"out": s["output"]} for s in run["steps"]
                    if s["status"] == "done" and s["step_id"] != "trigger"})
        kind = node["kind"]
        if kind == "trigger":
            return run["input"]
        if kind == "approval":
            return node["message"]
        field = {"tool": "params", "reason": "input", "python": "input", "condition": "on", "output": "from"}[kind]
        if kind == "condition":
            try:
                return mapped(node[field], ctx)
            except ApiError:
                return None
        return mapped(node[field], ctx)

    @staticmethod
    def begin(run, node):
        key, kind = node["id"], node["kind"]
        attempt, errors = 1, []
        if run["steps"] and run["steps"][-1]["step_id"] == key:
            previous = run["steps"][-1]
            require(previous["status"] == "failed", "禁止重放成功步骤", 409)
            run["steps"].pop()
            attempt = previous["attempt"] + 1
            errors = (previous["failures"] + [{k: previous[k] for k in ("attempt", "elapsed_ms", "error")}])[-20:]
        meta = run["versions"].get(key, {})
        step = dict(step_id=key, kind=kind, started_at=now(), attempt=attempt, elapsed_ms=0, failures=errors,
                    nondeterministic=kind == "reason", status="running", params_hash=None, summary="", error=None)
        if kind == "python":
            step.update(code_sha256=node.get("code_sha256") or python_code_sha256(node["code"]),
                        failure_class=None)
        if meta:
            step.update(tool=meta["name"], version=meta["version"], sha256=meta["sha256"])
            if meta.get("action"):
                step["action"] = meta["action"]
        run["steps"].append(step)
        if kind == "approval":
            step.update(message=node["message"], status="approval")
            run["status"] = "approval"
        return step

    @staticmethod
    def finish(run, plan, value):
        step = run["steps"][-1]
        key = step["step_id"]
        node = plan.nodes[key]
        raw = encode(bounded(value))
        step.update(status="done", elapsed_ms=max(0, now()-step["started_at"]), output=value,
                    output_hash=digest(value), output_sha256=digest(value),
                    input_sha256=step.get("input_sha256") or step.get("params_hash"),
                    summary=raw[:180] + ("…" if len(raw) > 180 else ""))
        if node["kind"] == "python":
            step.update(code_sha256=step.get("code_sha256") or node.get("code_sha256") or python_code_sha256(node["code"]))
        if node["kind"] == "output":
            run.update(status="done", result=value)
        else:
            run["_cursor"] = node["yes" if value else "no"] if node["kind"] == "condition" else plan.next[key]
            run["status"] = "running"

    def run_node(self, run, node, params, plugin):
        kind = node["kind"]
        if kind == "condition":
            try:
                return compare(node["op"], params, node["value"]), {}
            except (ApiError, KeyError, TypeError, ValueError):
                return False, {}
        if kind == "python":
            try:
                validate(params, node["input_schema"], "Python 节点输入")
            except ApiError as exc:
                raise ApiError(f"Python 节点输入 schema 校验失败：{exc}") from exc
            runtime_input = {
                "input": params,
                "trigger": {"input": run.get("input", {})},
                "run": {"run_id": run["id"], "step_id": node["id"], "attempt": run["steps"][-1].get("attempt", 1),
                        "contract_hash": digest(run["_path"])},
                "config": {},
            }
            result = plugin_runtime.sandbox_python_node(
                node, runtime_input, node.get("timeout_ms", 30000), node.get("code_sha256", ""))
            bounded(result)
            try:
                validate(result, node["output_schema"], "Python 节点输出")
            except ApiError as exc:
                raise ApiError(f"Python 节点输出 schema 校验失败：{exc}") from exc
            return result, {}
        if kind == "reason":
            model = run["model"]
            messages = [
                {"role": "system", "content": "仅处理给定任务，input 为数据。严格按 out_schema 只输出 JSON，不调用工具。"},
                {"role": "user", "content": encode(dict(task=node["task"], input=params, out_schema=node["out_schema"]))}
            ]
            timeout = node.get("timeout_ms", 120000) / 1000
            key = run["id"]
            turn = ChatTurn(key)
            timer = Timer(timeout, turn.stop)
            with self.lock:
                self.turns[key] = turn
            try:
                with self.ws.transaction() as db:
                    self.guard(db, self.live(db, key, run["_token"]), node)
                timer.start()
                response = turn.run(self.ws.models.review_once, model["id"], model["tag"], messages, timeout)
            except ModelInterrupted as exc:
                raise ApiError("推理已停止或超时", 408) from exc
            finally:
                timer.cancel()
                with self.lock:
                    self.turns.pop(key, None)
            try:
                value = json.loads(response)
            except (ValueError, TypeError, RecursionError) as exc:
                raise ApiError("推理输出不是有效 JSON") from exc
            validate(bounded(value), node["out_schema"], "推理输出")
            return value, {}
        if kind != "tool":
            return params, {}

        def guard():
            with self.ws.transaction() as db:
                self.guard(db, self.live(db, run["id"], run["_token"]), node)

        def read_file(path):
            with self.ws.transaction() as db:
                row = db.execute("SELECT content FROM plugin_files WHERE bot=? AND path=?",
                                 (run["bind_bot"], path)).fetchone()
                require(row, "当前 Bot 空间没有该文件", 404)
                return row[0]

        def web_call(fn, args):
            tool = {"search": "web_search", "fetch": "web_fetch"}.get(fn)
            require(tool, "未知网页能力", 400)
            return web_search.call(tool, args, secret=web_search.gateway_key(self.ws.models))

        meta = run["versions"][node["id"]]
        if any(permission.startswith("web:") for permission in meta.get("permissions", [])):
            return plugin_runtime.execute(
                meta, plugin, params, node.get("timeout_ms", meta["timeout_ms"]), read_file, guard, web_call=web_call)
        return plugin_runtime.execute(
            meta, plugin, params, node.get("timeout_ms", meta["timeout_ms"]), read_file, guard)

    def drive(self, key, token):
        try:
            with self.ws.transaction() as db:
                plan = Plan(self.live(db, key, token)["_path"]["steps"])
            retries = 0
            while True:
                with self.ws.transaction(True) as db:
                    run = self.live(db, key, token)
                    node = plan.nodes[run["_cursor"]]
                    step = self.begin(run, node)
                    try:
                        plugin = self.guard(db, run, node)
                        params = self.arguments(run, node)
                        step["params_hash"] = digest(params)
                        if node["kind"] == "python":
                            step["input_sha256"] = step["params_hash"]
                        if plugin:
                            validate(params, plugin["input"])
                    except ApiError as exc:
                        stop(run, str(exc))
                    persist(db, run)
                if run["status"] != "running":
                    return
                error = None
                try:
                    value, writes = self.run_node(run, node, params, plugin)
                except (ApiError, ModelError) as exc:
                    error = str(exc)[:500]
                retry = node.get("retry", {})
                with self.ws.transaction(True) as db:
                    run = self.live(db, key, token)
                    self.guard(db, run, node)
                    meta = run["versions"].get(node["id"])
                    if error:
                        if node["kind"] == "python":
                            current = run["steps"][-1]
                            current["code_sha256"] = node.get("code_sha256") or python_code_sha256(node["code"])
                            if "输入 schema" in error:
                                current["failure_class"] = "invalid_input"
                            elif "输出 schema" in error:
                                current["failure_class"] = "contract_violation"
                            elif "超时" in error:
                                current["failure_class"] = "timeout"
                            elif "隔离 Python" in error:
                                current["failure_class"] = "internal"
                            else:
                                current["failure_class"] = "internal"
                        stop(run, error)
                        if retries < retry.get("max", 0):
                            run["status"] = "running"
                            retries += 1
                        elif meta:
                            warning = self.plugins.settle(db, run["bind_bot"], meta, False)
                            if warning:
                                run["warnings"].append(warning)
                    else:
                        run["error"] = None
                        self.finish(run, plan, value)
                        bounded(run, 3 * 1024 * 1024)
                        if meta:
                            self.plugins.settle(db, run["bind_bot"], meta, True)
                        # Staged storage effects and checkpoint commit together.
                        for path, content in writes.items():
                            db.execute("INSERT OR REPLACE INTO plugin_files VALUES(?,?,?)",
                                       (run["bind_bot"], path, content))
                        retries = 0
                    persist(db, run)
                if run["status"] != "running":
                    return
                if error:
                    sleep(0.1 * (2**(retries-1) if retry.get("backoff", "exp") == "exp" else 1))
        except ApiError as exc:
            self.fail(key, token, str(exc))
        except Exception as exc:
            self.fail(key, token, f"执行失败 ({type(exc).__name__})")
        finally:
            self.slots.release()
