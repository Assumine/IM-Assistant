"""The v1 plugin language. No expression evaluation or remote schema resolution."""
import json
import re
from hashlib import sha256
from graphlib import CycleError, TopologicalSorter

from api_fields import ApiError, text_field

NAME = r"[a-z][a-z0-9-]{0,62}"
VERSION = r"(?:0|[1-9]\d{0,5})(?:\.(?:0|[1-9]\d{0,5})){2}"
ID = r"[A-Za-z_][A-Za-z0-9_-]{0,63}"
FIELD = r"[\w-]+"
REF = re.compile(rf"\$({ID})(?:\.({FIELD}(?:\.{FIELD})*))?")
MAX_DATA = 256 * 1024


def require(ok, message, status=400):
    if not ok:
        raise ApiError(message, status)


def encode(value):
    try:
        result = json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False)
        result.encode("utf-8")
        return result
    except (TypeError, ValueError, RecursionError) as exc:
        raise ApiError("无效 JSON 值") from exc


def digest(value):
    return sha256(encode(value).encode()).hexdigest()


def bounded(value, limit=MAX_DATA):
    require(len(encode(value).encode()) <= limit, "输入或输出超过大小限制", 413)
    return value


def match(value, pattern, label):
    require(isinstance(value, str) and re.fullmatch(pattern, value), label + " 格式无效")
    return value


def integer(value, low, high, label):
    require(type(value) is int and low <= value <= high, f"{label} 应为 {low} 到 {high} 的整数")
    return value


def fields(obj, allowed, required=()):
    require(isinstance(obj, dict) and set(required) <= set(obj) <= set(allowed), "字段缺失或包含不支持的字段")


TYPES = {"object": (dict,), "array": (list,), "boolean": (bool,), "string": (str,),
         "number": (int, float), "integer": (int,), "null": (type(None),)}


def schema(s, depth=0):
    require(depth <= 12, "Schema 嵌套过深")
    fields(s, ("type", "description", "title", "enum", "const", "properties", "required", "additionalProperties",
               "items", "minimum", "maximum", "minLength", "maxLength", "minItems", "maxItems"), ["type"])
    require(isinstance(s["type"], str) and s["type"] in TYPES, "不支持的 Schema 类型")
    props, required = s.get("properties", {}), s.get("required", [])
    require(isinstance(props, dict) and isinstance(required, list) and all(isinstance(k, str) for k in required)
            and len(set(required)) == len(required) and type(s.get("additionalProperties", True)) is bool, "对象 Schema 无效")
    for sub in props.values():
        schema(sub, depth + 1)
    if "items" in s:
        schema(s["items"], depth + 1)
    if "enum" in s:
        require(isinstance(s["enum"], list) and 0 < len(s["enum"]) <= 128, "enum 无效")
    for key in ("minimum", "maximum", "minLength", "maxLength", "minItems", "maxItems"):
        if key in s:
            require(type(s[key]) in (int, float) if key in ("minimum", "maximum")
                    else type(s[key]) is int and s[key] >= 0, "Schema 范围无效")


def validate(value, s, where="输入"):
    kind = s["type"]
    require(type(value) in TYPES[kind], f"{where} 应为 {kind}")
    if "enum" in s or "const" in s:
        raw = encode(value)
        require(("const" not in s or raw == encode(s["const"])) and
                ("enum" not in s or any(raw == encode(x) for x in s["enum"])), f"{where} 不在允许范围")
    if kind == "object":
        props = s.get("properties", {})
        for key in s.get("required", []):
            require(key in value, f"{where} 缺少 {key}")
        for key, child in value.items():
            if key in props:
                validate(child, props[key], f"{where}.{key}")
            else:
                require(s.get("additionalProperties", True), f"{where} 不允许 {key}")
    if kind in ("array", "string"):
        suffix = "Items" if kind == "array" else "Length"
        require(s.get("min"+suffix, 0) <= len(value) <= s.get("max"+suffix, MAX_DATA), f"{where} 长度不符")
        if "items" in s and kind == "array":
            for i, child in enumerate(value):
                validate(child, s["items"], f"{where}[{i}]")
    if kind in ("number", "integer"):
        require(s.get("minimum", value) <= value <= s.get("maximum", value), f"{where} 超出范围")


PYTHON_ALLOWED_IMPORTS = {"json", "math", "re", "statistics", "datetime", "decimal", "collections", "itertools", "functools", "operator", "sys"}
PYTHON_BLOCKED_IMPORTS = {"socket", "http", "urllib", "requests", "httpx", "aiohttp", "ftplib", "smtplib",
                          "subprocess", "os", "pathlib", "shutil", "ctypes", "multiprocessing", "ssl"}


def python_code_sha256(source):
    require(isinstance(source, str) and 1 <= len(source) <= 20000, "Python 源码长度须为 1–20000 字符")
    return sha256(source.encode("utf-8")).hexdigest()


def validate_python_node(node):
    schema(node.get("input_schema"))
    schema(node.get("output_schema"))
    source = node.get("code")
    require(isinstance(source, str) and 1 <= len(source) <= 20000, "Python 节点缺少源码或源码过长")
    declared = node.get("imports_allow", [])
    require(isinstance(declared, list) and all(isinstance(item, str) for item in declared), "imports_allow 必须是字符串数组")
    require(set(declared) <= PYTHON_ALLOWED_IMPORTS and not (set(declared) & PYTHON_BLOCKED_IMPORTS),
            "imports_allow 包含不允许的模块")
    code_hash = node.get("code_sha256")
    if code_hash is not None:
        match(code_hash, r"[0-9a-f]{64}", "code_sha256")
        require(code_hash == python_code_sha256(source), "code_sha256 与源码不一致")
    memory = node.get("memory_limit", 256)
    require(type(memory) is int and 16 <= memory <= 512, "memory_limit 须为 16–512 MiB")
    timeout = node.get("timeout_ms", 30000)
    require(type(timeout) is int and 100 <= timeout <= 60000, "Python 节点 timeout_ms 须为 100–60000")
    require(node.get("network", False) is False and node.get("fs_write", False) is False, "Python 节点固定禁网且禁止写文件系统")


def check_wiring(node, spec, sources, ctx):
    """Preflight what can be known before any plugin call, including untaken branches."""
    def check(value, expected, label):
        kind = expected.get("type")
        if isinstance(value, dict):
            require(kind in (None, "object"), f"{label} 需要 {kind}")
            props = expected.get("properties", {})
            require(set(expected.get("required", [])) <= set(value), f"{label} 缺少必填参数")
            for field, child in value.items():
                require(field in props or expected.get("additionalProperties", True), f"{label} 不允许 {field}")
                check(child, props.get(field, {}), label+"."+field)
        elif isinstance(value, list):
            require(kind in (None, "array"), f"{label} 需要 {kind}")
            for child in value:
                check(child, expected.get("items", {}), label+"[]")
        else:
            root, parts = reference(value)
            if root == "trigger":
                try:
                    actual = resolve(value, ctx)
                except ApiError:
                    if node["kind"] == "condition":
                        return
                    raise
                if kind:
                    validate(actual, expected, label)
                return
            origin = sources[root]
            for key in parts[1:]:
                if origin.get("type") == "object":
                    props = origin.get("properties", {})
                    require(key in props or origin.get("additionalProperties", True), f"{value} 引用了不存在的字段")
                    origin = props.get(key, {})
                elif origin.get("type") == "array":
                    require(re.fullmatch(r"0|[1-9]\d{0,5}", key), f"{value} 数组下标无效")
                    origin = origin.get("items", {})
                else:
                    require(not origin, f"{value} 不能读取子字段")
                    break
            source_type = origin.get("type")
            require(not kind or not source_type or source_type == kind or
                    (kind == "number" and source_type == "integer"), f"{label} 和 {value} 的类型不一致")

    field = {"tool": "params", "reason": "input", "python": "input", "condition": "on", "output": "from"}.get(node["kind"])
    if field:
        check(node[field], spec, node["id"])


def reference(value):
    ref = REF.fullmatch(value) if isinstance(value, str) else None
    require(ref, "需要 $trigger.input 或 $上游步骤.out 引用")
    return ref[1], ref[2].split(".") if ref[2] else []


def resolve(ref, context):
    root, parts = reference(ref)
    require(root in context, f"缺少上游 {root}")
    v = context[root]
    for key in parts:
        if isinstance(v, dict) and key in v:
            v = v[key]
        elif isinstance(v, list) and re.fullmatch(r"0|[1-9]\d{0,5}", key) and int(key) < len(v):
            v = v[int(key)]
        else:
            raise ApiError(f"引用字段不存在：{ref}")
    return v


def mapping(tree, lookup, *, literals=False, depth=0):
    require(depth <= 12, "映射嵌套过深")
    if isinstance(tree, dict):
        return {k: mapping(v, lookup, literals=literals, depth=depth+1) for k, v in tree.items()}
    if isinstance(tree, list):
        return [mapping(v, lookup, literals=literals, depth=depth+1) for v in tree]
    if literals and not (isinstance(tree, str) and tree.startswith("$")):
        return tree
    return lookup(tree)


def mapped(tree, context, *, literals=False):
    # Limit expansion before serializing many references to the same large result.
    remaining = MAX_DATA

    def read(ref):
        nonlocal remaining
        v = resolve(ref, context)
        remaining -= len(encode(v).encode())
        require(remaining >= 0, "映射展开后超出限制")
        return v

    return bounded(mapping(tree, read, literals=literals))


OPS = {
    "calc": {"group_count", "sort_desc", "count", "sum", "add", "subtract", "multiply", "divide"},
    "file": {"read", "write"}, "http": {"get"}, "web": {"search", "fetch"},
    "regex": {"search", "findall", "replace"}, "template": {"render"},
}


def check_plugin(plugin, meta):
    if "actions" in plugin:
        fields(plugin, ("name", "version", "kind", "permissions", "actions"),
               ("name", "version", "actions"))
        require(meta["kind"] == "declarative", "只有声明式插件支持多个动作")
        for key in ("name", "version", "kind", "permissions"):
            require(plugin.get(key, meta[key]) == meta[key], f"插件 {key} 与目录不一致")
        actions = plugin["actions"]
        require(isinstance(actions, dict) and 1 <= len(actions) <= 24, "插件应有 1–24 个动作")
        declared = set()
        for key, action in actions.items():
            match(key, NAME, "动作名")
            fields(action, ("input", "output", "steps", "result", "permissions"), ("permissions",))
            perms = action["permissions"]
            require(isinstance(perms, list) and all(isinstance(p, str) and p in meta["permissions"] for p in perms)
                    and len(set(perms)) == len(perms), "动作权限必须来自插件授权")
            declared.update(perms)
            check_plugin({**action, "name": meta["name"], "version": meta["version"]},
                         {**meta, "permissions": perms})
        require(declared == set(meta["permissions"]), "插件声明的权限必须有对应动作")
        return
    fields(plugin, ("name", "version", "kind", "input", "output", "steps", "result", "language", "source",
                    "permissions", "primitives"), ["input", "output", "name", "version"])
    for key in ("name", "version", "kind", "permissions"):
        require(plugin.get(key, meta[key]) == meta[key], f"插件 {key} 与目录不一致")
    schema(plugin["input"])
    schema(plugin["output"])
    if meta["kind"] == "code":
        require(not meta["permissions"] and plugin.get("language") in ("py", "js")
                and "steps" not in plugin and "result" not in plugin, "脚本只允许无网络、无文件权限的独立沙箱")
        text_field(plugin.get("source"), "脚本", 64000)
        return
    require("source" not in plugin and "language" not in plugin and plugin.get("primitives", 1) == 1,
            "声明式插件只能使用内置 v1 原语")
    steps = plugin.get("steps")
    require(isinstance(steps, list) and 1 <= len(steps) <= 32, "原语应有 1–32 步")
    names = {"input"}

    def check(ref):
        require(reference(ref)[0] in names, f"原语引用未定义：{ref}")

    for step in steps:
        fields(step, ("op", "fn", "in", "out"), ["op", "in", "out"])
        op, fn = step["op"], step.get("fn")
        require(isinstance(op, str) and op in OPS and isinstance(step["in"], dict), "原语无效")
        if fn is None and len(OPS[op]) == 1:
            fn = next(iter(OPS[op]))
        require(isinstance(fn, str) and fn in OPS[op], "原语函数无效")
        if op in ("http", "file", "web"):
            prefix = {"http": "http:", "file": f"file:{fn}:", "web": f"web:{fn}"}[op]
            require(any(p.startswith(prefix) for p in meta["permissions"]), f"原语缺少 {prefix} 权限声明")
        if op == "web":
            expected = "query" if fn == "search" else "url"
            require(set(step["in"]) == {expected} and isinstance(step["in"][expected], str)
                    and step["in"][expected].startswith("$"), "网页原语参数必须是单个数据引用")
        if op == "calc":
            require("by" not in step["in"] or isinstance(step["in"]["by"], str), "分组字段无效")
        mapping(step["in"], check, literals=True)
        name = match(step["out"], ID, "原语输出名")
        require(name not in names, "原语输出名重复")
        names.add(name)
    if "result" in plugin:
        mapping(plugin["result"], check)
    elif plugin["output"]["type"] == "object":
        require(set(plugin["output"].get("properties", {})) <= names - {"input"}, "必须显式映射输出字段")


KINDS = {"trigger": {"input_schema"}, "tool": {"tool", "params", "timeout_ms", "retry", "on_error"},
         "reason": {"task", "input", "out_schema", "timeout_ms"},
         "python": {"input", "input_schema", "output_schema", "code", "code_sha256", "timeout_ms",
                    "memory_limit", "imports_allow", "network", "fs_write", "retry", "on_error"},
         "condition": {"on", "op", "value", "yes", "no"},
         "approval": {"message"}, "output": {"from"}}


class Plan:
    """A single token walks the graph. A reference must dominate the consuming step."""
    def __init__(self, steps):
        require(isinstance(steps, list) and 1 <= len(steps) <= 64, "路径需要 1–64 个步骤")
        self.nodes, self.next, self.tools = {}, {}, {}
        for i, step in enumerate(steps):
            require(isinstance(step, dict), "步骤必须是对象")
            key = match(step.get("id"), ID, "步骤编号")
            k = step.get("kind")
            require(isinstance(k, str) and k in KINDS and key not in self.nodes, f"{key} 编号重复或类型无效")
            fields(step, KINDS[k] | {"id", "kind", "out"} | ({"next"} if k not in ("condition", "output") else set()))
            if "out" in step:
                match(step["out"], ID, "输出名")
            require((key != "trigger" or k == "trigger") and (k != "trigger" or i == 0), "trigger 只能是入口")
            self.nodes[key] = step
            if k == "trigger" and "input_schema" in step:
                schema(step["input_schema"])
            if k == "tool":
                tool = match(step.get("tool"), rf"{NAME}(?:@{VERSION})?(?:/{NAME})?", "插件或动作")
                package, _, action = tool.partition("/")
                name, _, version = package.partition("@")
                self.tools[key] = (name, version, action)
                require(isinstance(step.get("params"), dict), "工具参数必须为对象")
                retry = step.get("retry", {})
                fields(retry, ("max", "backoff"))
                integer(retry.get("max", 0), 0, 5, "重试次数")
                require(retry.get("backoff", "exp") in ("exp", "fixed") and step.get("on_error", "abort") == "abort",
                        "不支持的失败处理方式")
            if "timeout_ms" in step:
                integer(step["timeout_ms"], 1, 600000 if k == "reason" else 60000, "超时")
            if k == "python":
                validate_python_node(step)
                require(isinstance(step.get("input"), dict), "Python 节点缺少 input 映射")
                retry = step.get("retry", {})
                fields(retry, ("max", "backoff"))
                integer(retry.get("max", 0), 0, 5, "重试次数")
                require(retry.get("backoff", "exp") in ("exp", "fixed") and step.get("on_error", "abort") == "abort",
                        "不支持的失败处理方式")
            if k == "reason":
                text_field(step.get("task"), "推理任务", 8000)
                require("input" in step, "缺少显式推理输入")
                schema(step.get("out_schema"))
            if k == "approval":
                text_field(step.get("message"), "审批提示", 1000)
            if k == "condition":
                require(step.get("op") in ("empty", "eq", "ne", "gt", "gte", "lt", "lte", "contains")
                        and "value" in step, "条件运算或比较值无效")
                require(step["op"] != "empty" or type(step["value"]) is bool, "empty 必须比较布尔值")

        ids = list(self.nodes)
        self.start = ids[0]
        parents = {key: set() for key in ids}
        for i, (key, step) in enumerate(self.nodes.items()):
            k = step["kind"]
            if k == "output":
                continue
            if k == "condition":
                targets = [step.get("yes"), step.get("no")]
                require(targets[0] != targets[1], "条件必须连接两个不同分支")
            else:
                targets = [step.get("next", ids[i+1] if i+1 < len(ids) else None)]
                self.next[key] = targets[0]
            for target in targets:
                require(isinstance(target, str) and target in parents, f"{key} 后继无效，路径必须以 output 结束")
                parents[target].add(key)
        try:
            order = list(TopologicalSorter(parents).static_order())
        except CycleError as exc:
            raise ApiError("路径不允许循环") from exc
        self.refs = {}
        available = {}
        for key in order:
            require(key == self.start or parents[key], f"步骤 {key} 不可达")
            upstream = set.intersection(*(available[src] for src in parents[key])) if parents[key] else set()
            step = self.nodes[key]
            ref_key = {"tool": "params", "reason": "input", "python": "input", "output": "from", "condition": "on"}.get(step["kind"])
            refs = self.refs[key] = []
            if ref_key:
                require(ref_key in step, f"{key} 缺少 {ref_key}")
                if ref_key in ("from", "on"):
                    reference(step[ref_key])
                mapping(step[ref_key], refs.append)
                for ref in refs:
                    root, parts = reference(ref)
                    require(parts and ((root == "trigger" and parts[0] == "input") or
                                       (root in upstream and root != "trigger" and parts[0] == "out")),
                            f"{key} 的引用 {ref} 不保证有值，不能跨分支或引用未来步骤")
            available[key] = upstream | {key}
