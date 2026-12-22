"""Version 1 primitives. File writes are staged until the run checkpoint commits."""
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from collections import Counter
from pathlib import Path
from threading import Thread
from time import monotonic
from uuid import uuid4

from api_fields import ApiError
from plugin_catalog import docker_image
from plugin_spec import MAX_DATA, OPS, bounded, encode, fields, mapped, require, validate


def calculate(fn, a):
    if fn in ("add", "subtract", "multiply", "divide"):
        x, y = a["a"], a["b"]
        require(all(type(v) in (float, int) for v in (x, y)), "计算需要数值")
        if fn == "divide":
            require(y != 0, "不能除以零")
            return x / y
        return x + y if fn == "add" else x - y if fn == "subtract" else x * y
    rows = a["list"]
    require(isinstance(rows, list), "需要数组")
    if fn == "count":
        return len(rows)
    if fn == "sum":
        require(all(type(v) in (int, float) for v in rows), "sum 需要数值")
        return sum(rows)
    if fn == "group_count":
        key = a["by"]
        require(isinstance(key, str) and key != "count" and
                all(isinstance(r, dict) and isinstance(r.get(key), str) for r in rows), "分组字段无效")
        return [{key: k, "count": n} for k, n in Counter(r[key] for r in rows).items()]
    return sorted(rows, key=lambda row: row[a.get("by", "count")] if isinstance(row, dict) else row, reverse=True)


def isolated(op, fn, args, perms, timeout):
    command = ([sys.executable, "--plugin-worker"] if getattr(sys, "frozen", False) else
               [sys.executable, "-I", str(Path(__file__).with_name("plugin_worker.py"))])
    safe_env = {k: v for k, v in os.environ.items() if k.upper() in ("SYSTEMROOT", "TEMP", "TMP", "WINDIR")}
    job = encode(dict(op=op, fn=fn, args=args, permissions=perms, timeout=timeout)).encode()
    try:
        r = subprocess.run(command, env=safe_env, input=job, capture_output=True, timeout=timeout, check=True,
                           creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        doc = json.loads(r.stdout)
    except subprocess.TimeoutExpired as exc:
        raise ApiError("原语执行超时", 408) from exc
    except (OSError, ValueError, subprocess.SubprocessError) as exc:
        raise ApiError("原语执行失败", 502) from exc
    if "error" in doc:
        raise ApiError(doc["error"])
    return doc["result"]


def sandbox_code(plugin, params, timeout):
    """An optional local Docker runtime. The image must contain GNU timeout and the interpreter."""
    lang = plugin["language"]
    image = docker_image(lang)
    require(image, "未配置隔离脚本运行时", 409)
    name = "im-plugin-" + uuid4().hex
    command = ["docker", "run", "--rm", "--pull=never", "--name", name, "--network=none",
               "--read-only", "--cap-drop=ALL", "--security-opt=no-new-privileges", "--user=65534:65534",
               "--pids-limit=32", "--memory=96m", "--cpus=0.5", "--log-driver=none", "-i",
               "--entrypoint=/usr/bin/timeout", image, "-s", "KILL", f"{timeout:.3f}s"]
    command += ["python3", "-I", "-B", "-c"] if lang == "py" else ["node", "--disable-proto=throw", "-e"]
    command.append(plugin["source"])
    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    output = []

    def communicate():
        try:
            with process.stdin as stream:
                stream.write(encode(params).encode())
            output.append(process.stdout.read(MAX_DATA+1))
        except OSError:
            return

    with subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                          creationflags=flags) as process:
        worker = Thread(target=communicate, daemon=True)
        worker.start()
        try:
            process.wait(timeout=timeout)
            worker.join(timeout=1)
            require(process.returncode == 0 and output and len(output[0]) <= MAX_DATA, "脚本执行失败或输出过大")
            return json.loads(output[0])
        except subprocess.TimeoutExpired as exc:
            process.kill()
            try:
                subprocess.run(["docker", "rm", "-f", name], capture_output=True, timeout=5, creationflags=flags)
            except (OSError, subprocess.SubprocessError):
                pass
            raise ApiError("脚本执行超时", 408) from exc


PYTHON_NODE_BOOTSTRAP = r"""
import builtins, json, os, sys
payload = json.loads(sys.stdin.buffer.read().decode("utf-8"))
try:
    sys.stdout.reconfigure(encoding="utf-8")
except Exception:
    pass
_allowed = set(payload.get("allowed") or [])
_roots = tuple(payload.get("roots") or ())
_real_import = builtins.__import__

def _guarded_import(name, *args, **kwargs):
    root = name.split(".")[0]
    if root not in _allowed and root != "builtins":
        raise ImportError("import not allowed: " + name)
    return _real_import(name, *args, **kwargs)

builtins.__import__ = _guarded_import
_BLOCKED_PREFIXES = ("socket.", "urllib.", "http.", "ftplib.", "smtplib.", "poplib.", "imaplib.", "telnetlib.", "subprocess.", "ctypes.", "webbrowser.", "winreg.")
_BLOCKED_EVENTS = {"os.system", "os.spawn", "os.exec", "os.posix_spawn", "os.fork", "os.remove", "os.rename",
                   "os.mkdir", "os.makedirs", "os.rmdir", "os.chmod", "os.chown", "os.link", "os.symlink",
                   "os.truncate", "shutil.rmtree", "shutil.move", "shutil.copyfile"}

def _inside(path):
    if not _roots:
        return True
    try:
        real = os.path.abspath(os.fspath(path))
    except Exception:
        return False
    for root in _roots:
        base = os.path.abspath(root)
        if real == base or real.startswith(base.rstrip(os.sep) + os.sep):
            return True
    return False

def _audit(event, args):
    if event.startswith(_BLOCKED_PREFIXES) or event in _BLOCKED_EVENTS:
        raise PermissionError("blocked operation: " + event)
    if event == "open" and len(args) >= 3:
        path, mode, flags = args[0], args[1], args[2]
        writing = any(ch in str(mode or "") for ch in "wax+") or bool((flags or 0) & (os.O_WRONLY | os.O_RDWR | os.O_CREAT | os.O_TRUNC | os.O_APPEND))
        if writing:
            raise PermissionError("file writes are disabled")
        if isinstance(path, (str, bytes, os.PathLike)) and not _inside(path):
            raise PermissionError("file access outside the runtime is disabled")
    elif event in ("os.listdir", "os.scandir", "os.chdir") and args:
        if isinstance(args[0], (str, bytes, os.PathLike)) and not _inside(args[0]):
            raise PermissionError("directory access outside the runtime is disabled")

sys.addaudithook(_audit)
scope = {"__builtins__": builtins, "__name__": "__main__",
         "input": payload.get("input", {}), "trigger": payload.get("trigger", {}),
         "run": payload.get("run", {}), "config": payload.get("config", {})}
exec(compile(payload.get("code", ""), "<python-node>", "exec"), scope)
"""


def _run_python_process(command, payload, timeout, tmp, safe_env=False):
    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    env = None
    if safe_env:
        env = {k: v for k, v in os.environ.items() if k.upper() in ("SYSTEMROOT", "WINDIR", "TEMP", "TMP")}
        env.update({"PYTHONHASHSEED": "0", "PYTHONDONTWRITEBYTECODE": "1", "PYTHONIOENCODING": "utf-8"})
        if tmp:
            env.update({"TEMP": tmp, "TMP": tmp})
    output = []

    def communicate(process):
        try:
            with process.stdin as stream:
                stream.write(encode(payload).encode())
            output.append(process.stdout.read(MAX_DATA + 1))
        except OSError:
            return

    with subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                          cwd=tmp or None, env=env, creationflags=flags) as process:
        worker = Thread(target=communicate, args=(process,), daemon=True)
        worker.start()
        try:
            process.wait(timeout=timeout)
            worker.join(timeout=1)
            require(process.returncode == 0 and output and len(output[0]) <= MAX_DATA, "Python 节点执行失败或输出过大")
            result = json.loads(output[0])
            require(isinstance(result, dict), "Python 节点输出必须是对象")
            return result
        except subprocess.TimeoutExpired as exc:
            process.kill()
            if os.name == "nt":
                try:
                    subprocess.run(["taskkill", "/PID", str(process.pid), "/T", "/F"], capture_output=True, timeout=5,
                                   creationflags=flags)
                except (OSError, subprocess.SubprocessError):
                    pass
            raise ApiError("Python 节点执行超时") from exc


def sandbox_python_node(node, runtime_input, timeout_ms, code_sha256):
    """Run a deterministic Python path node in Docker, or the explicitly enabled local runtime."""
    timeout = min(timeout_ms, node.get("timeout_ms", 30000)) / 1000
    allowed = list(dict.fromkeys(node.get("imports_allow", [])))
    payload = {
        "input": runtime_input.get("input", {}), "trigger": runtime_input.get("trigger", {}),
        "run": runtime_input.get("run", {}), "config": runtime_input.get("config", {}),
        "code": node["code"], "allowed": allowed,
    }
    image = docker_image("py")
    if image:
        name = "im-path-python-" + uuid4().hex
        # The image and Docker flags enforce no network, no writable filesystem, and hard resource limits.
        command = ["docker", "run", "--rm", "--pull=never", "--name", name, "--network=none",
                   "--read-only", "--cap-drop=ALL", "--security-opt=no-new-privileges", "--user=65534:65534",
                   "--pids-limit=32", f"--memory={int(node.get('memory_limit', 256))}m", "--cpus=0.5",
                   "--log-driver=none", "-e", "PYTHONHASHSEED=0", "-e", "PYTHONDONTWRITEBYTECODE=1", "-i",
                   "--entrypoint=/usr/bin/timeout", image, "-s", "KILL", f"{timeout:.3f}s",
                   "python3", "-I", "-B", "-c", PYTHON_NODE_BOOTSTRAP]
        try:
            return _run_python_process(command, payload, timeout, None)
        except ApiError as exc:
            if "超时" in str(exc):
                try:
                    subprocess.run(["docker", "rm", "-f", name], capture_output=True, timeout=5,
                                   creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
                except (OSError, subprocess.SubprocessError):
                    pass
            raise
    if os.environ.get("IM_PLUGIN_PYTHON_RUNTIME") != "local":
        raise ApiError("未配置隔离 Python 运行时", 409)
    tmp = tempfile.mkdtemp(prefix="codync-python-")
    try:
        payload["roots"] = [sys.prefix, sys.base_prefix, sys.exec_prefix, tmp]
        command = [sys.executable, "-I", "-B", "-c", PYTHON_NODE_BOOTSTRAP]
        return _run_python_process(command, payload, timeout, tmp, safe_env=True)
    except ApiError:
        raise
    except (OSError, ValueError, subprocess.SubprocessError) as exc:
        raise ApiError("Python 节点执行失败") from exc
    finally:
        shutil.rmtree(tmp, ignore_errors=True)

def execute(meta, plugin, params, timeout_ms, read_file, guard, web_call=None):
    deadline = monotonic() + min(timeout_ms, meta["timeout_ms"]) / 1000
    writes = {}
    perms = meta["permissions"]

    def remaining():
        guard()
        seconds = deadline - monotonic()
        require(seconds > 0, "插件执行超时", 408)
        return seconds

    def primitive(op, fn, args):
        if op == "calc":
            return calculate(fn, args)
        if op == "template":
            template = args["template"]
            require(isinstance(template, str) and len(template) <= 16000, "模板过长")
            length = 0

            def replace(m):
                nonlocal length
                value = args[m[1]]
                part = value if isinstance(value, str) else encode(value)
                length += len(part)
                require(length <= MAX_DATA, "模板输出太长")
                return part
            return re.sub(r"\{\{([\w-]+)\}\}", replace, template)
        if op == "file":
            path = args["path"]
            require(isinstance(path, str) and len(path) <= 200 and
                    all(re.fullmatch(r"[\w-][\w.-]*", p) for p in path.split("/")), "只能访问虚拟空间相对路径")
            prefix = f"file:{fn}:"
            require(any(p.startswith(prefix) and (path + "/").startswith(p[len(prefix):] + "/") for p in perms),
                    "文件超出插件授权范围", 403)
            if fn == "read":
                return writes[path] if path in writes else read_file(path)
            require(isinstance(args["content"], str), "文件内容应为文本")
            writes[path] = args["content"]
            bounded(writes)
            return True
        if op == "http":
            fields(args, {"url"}, ["url"])
        if op == "web":
            field = "query" if fn == "search" else "url"
            require(fn in ("search", "fetch") and f"web:{fn}" in perms, "插件缺少网页能力权限", 403)
            fields(args, {field}, [field])
            require(callable(web_call), "当前环境未配置网页能力", 503)
            return web_call(fn, args)
        return isolated(op, fn, args, perms, remaining())

    validate(bounded(params), plugin["input"])
    try:
        if meta["kind"] == "code":
            output = sandbox_code(plugin, params, remaining())
        else:
            ctx = {"input": params}
            for step in plugin["steps"]:
                remaining()
                op = step["op"]
                fn = step.get("fn") or next(iter(OPS[op]))
                args = mapped(step["in"], ctx, literals=True)
                value = primitive(op, fn, args)
                ctx[step["out"]] = bounded(value)
            if "result" in plugin:
                output = mapped(plugin["result"], ctx)
            elif plugin["output"]["type"] == "object" and plugin["output"].get("properties"):
                output = {k: ctx[k] for k in plugin["output"]["properties"]}
            else:
                output = value
        validate(bounded(output), plugin["output"], "插件输出")
        remaining()
        return output, writes
    except (ValueError, OSError, KeyError, IndexError, TypeError, ArithmeticError, RecursionError) as exc:
        raise ApiError("插件参数或输出无效") from exc
