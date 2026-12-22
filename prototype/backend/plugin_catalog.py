"""A pinned release catalog, a content-addressed installation store and independent Bot grants."""
import json
import os
import re
import shutil
import subprocess
import threading
from hashlib import sha1, sha256
from pathlib import Path
from time import monotonic

from api_fields import ApiError, boolean, find
from plugin_spec import NAME, VERSION, check_plugin, encode, integer, match, require

HOST = "1.1.0"
BUNDLED = Path(__file__).resolve().parent / "plugin_repo"
LIMIT = 512 * 1024


def git_id(kind, data):
    return sha1(kind.encode() + b" " + str(len(data)).encode() + b"\0" + data).digest()


def release_commit(name, version, raw):
    """Reproduce the bundled release's root commit without needing Git on the client."""
    obj = git_id("blob", raw)
    for item in ("plugin.json", version, name, "plugins"):
        obj = git_id("tree", (b"100644 " if item == "plugin.json" else b"40000 ") + item.encode() + b"\0" + obj)
    who = b"IM Plugins <plugins@example.invalid> 1704067200 +0000"
    return git_id("commit", b"tree " + obj.hex().encode() + b"\nauthor " + who + b"\ncommitter " + who
                  + b"\n\n" + f"{name}@{version}\n".encode()).hex()


def numeric(v):
    return tuple(map(int, v.split(".")))


def permission(value):
    match(value, r"(?:http:[a-z0-9.-]+|file:(?:read|write):[\w/-]+|web:(?:search|fetch))", "权限")
    if value.startswith("http:"):
        require(all(re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", k)
                    for k in value[5:].split(".")), "域名白名单无效")
    elif value.startswith("file:"):
        require(all(value.split(":")[2].split("/")), "文件权限范围无效")
    else:
        require(value in ("web:search", "web:fetch"), "网页权限无效")


def parse(raw):
    require(len(raw) <= LIMIT, "目录或插件过大")
    try:
        value = json.loads(raw)
        require(isinstance(value, dict), "目录或插件必须是对象")
        encode(value).encode()
        return value
    except (ValueError, RecursionError) as exc:
        raise ApiError("目录或插件 JSON 无效") from exc


def manifest(raw):
    doc = parse(raw)
    entries = doc.get("plugins")
    require(doc.get("schema") == 1 and isinstance(entries, list) and len(entries) <= 200, "不支持的插件目录")
    result = {}
    for p in entries:
        require(isinstance(p, dict), "目录条目无效")
        name = match(p.get("name"), NAME, "插件名")
        require(name not in result and isinstance(p.get("versions"), list), "重复或缺少版本")
        versions = {}
        for v in p["versions"]:
            require(isinstance(v, dict), "版本条目无效")
            ver = match(v.get("version"), VERSION, "版本")
            require(ver not in versions, "重复版本")
            meta = {**p, **v}
            perms = meta.get("permissions")
            require(isinstance(perms, list) and len(perms) <= 32, "需要声明权限")
            for item in perms:
                permission(item)
            require(len(set(perms)) == len(perms) and meta.get("kind") in ("declarative", "code"), "权限或类型无效")
            versions[ver] = dict(name=name, version=ver, kind=meta["kind"], permissions=sorted(perms),
                                 timeout_ms=integer(meta.get("timeout_ms"), 1, 60000, "插件超时"),
                                 min_host=match(meta.get("min_host"), VERSION, "最低宿主版本"),
                                 deprecated=boolean(meta.get("deprecated", False), "弃用"),
                                 commit=match(v.get("commit"), r"[0-9a-f]{40}", "完整 Git commit"),
                                 sha256=match(v.get("sha256"), r"[0-9a-f]{64}", "SHA-256"),
                                 size=integer(v.get("size"), 1, LIMIT, "包大小"))
        require(isinstance(p.get("latest"), str) and p["latest"] in versions, "缺少 latest 版本")
        result[name] = dict(name=name, description=str(p.get("description", ""))[:500], latest=p["latest"],
                            kind=versions[p["latest"]]["kind"], versions=versions)
        if "superseded_by" in p:
            result[name]["superseded_by"] = match(p["superseded_by"], NAME, "替代插件")
    return result


def docker_image(language):
    image = os.environ.get("IM_PLUGIN_IMAGE_" + language.upper(), "")
    if re.fullmatch(r"[a-z0-9./:_-]+@sha256:[0-9a-f]{64}", image) and shutil.which("docker"):
        return image


def compatible(meta, plugin=None):
    if numeric(meta["min_host"]) > numeric(HOST):
        return False
    if meta["kind"] == "code":
        return bool(docker_image(plugin["language"])) if plugin else any(docker_image(k) for k in ("py", "js"))
    return True


def git(repo, *args):
    env = dict(os.environ, GIT_TERMINAL_PROMPT="0", GCM_INTERACTIVE="Never", GIT_ALLOW_PROTOCOL="https")
    try:
        return subprocess.run(["git", "-C", str(repo), *args], env=env, check=True,
                              capture_output=True, timeout=25, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0)).stdout
    except (OSError, subprocess.SubprocessError) as exc:
        raise ApiError("读取插件 Git 仓库失败，请检查仓库、分支和访问权限", 502) from exc


class Source:
    def __init__(self, root):
        self.repo = None
        self.root = root
        cfg = root / "plugin-source.json"
        self.settings = parse(cfg.read_bytes()) if cfg.is_file() else {}

    def catalog(self):
        if not self.settings:
            return manifest((BUNDLED / "manifest.json").read_bytes())
        branch = match(self.settings.get("branch", "main"), r"[A-Za-z0-9][A-Za-z0-9_./-]*", "分支")
        require(".." not in branch, "分支无效")
        if "url" in self.settings:
            url = match(self.settings["url"], r"https://[a-zA-Z0-9.-]+/[\w./-]+", "仓库地址")
            repo = self.root / ("plugin-git-" + sha256(url.encode()).hexdigest()[:16])
            repo.mkdir(exist_ok=True)
            if not (repo / "HEAD").exists():
                git(repo, "init", "--bare")
                git(repo, "remote", "add", "origin", url)
                git(repo, "config", "remote.origin.promisor", "true")
                git(repo, "config", "remote.origin.partialclonefilter", "blob:none")
            require(git(repo, "remote", "get-url", "origin").decode().strip() == url, "插件仓库变更")
            git(repo, "fetch", "--no-tags", "--filter=blob:none", "origin",
                f"+refs/heads/{branch}:refs/heads/{branch}")
        else:
            path = self.settings.get("path")
            require(isinstance(path, str) and Path(path).is_absolute(), "需要 Git 仓库绝对路径")
            repo = Path(path)
        self.repo = repo
        self.head = git(repo, "rev-parse", "--verify", f"refs/heads/{branch}^{{commit}}").decode().strip()
        return manifest(self.blob(self.head, "manifest.json"))

    def blob(self, commit, path):
        obj = f"{commit}:{path}"
        require(int(git(self.repo, "cat-file", "-s", obj)) <= LIMIT, "插件文件过大")
        return git(self.repo, "cat-file", "blob", obj)

    def download(self, meta):
        name, ver, commit = meta["name"], meta["version"], meta["commit"]
        path = f"plugins/{name}/{ver}/plugin.json"
        if self.repo:
            git(self.repo, "merge-base", "--is-ancestor", commit, self.head)
            raw = self.blob(commit, path)
        else:
            raw = (BUNDLED / path).read_bytes()
            require(release_commit(name, ver, raw) == commit, "内置发布提交不符")
        require(len(raw) == meta["size"] and sha256(raw).hexdigest() == meta["sha256"], "插件长度或 SHA-256 不符")
        check_plugin(parse(raw), meta)
        return raw


class Catalog:
    def __init__(self, ws, db):
        self.ws, self.root = ws, ws.database.parent
        self.lock = threading.RLock()
        self.closed = threading.Event()
        self.index, self.refreshed, self.problem = {}, None, None
        db.execute("CREATE TABLE IF NOT EXISTS plugin_blobs(sha TEXT PRIMARY KEY,raw BLOB NOT NULL)")
        db.execute("""CREATE TABLE IF NOT EXISTS plugin_installs(
            name TEXT,version TEXT,meta TEXT NOT NULL,PRIMARY KEY(name,version))""")
        db.execute("""CREATE TABLE IF NOT EXISTS plugin_grants(
            bot TEXT,name TEXT,payload TEXT NOT NULL,PRIMARY KEY(bot,name))""")
        db.execute("""CREATE TABLE IF NOT EXISTS plugin_files(
            bot TEXT,path TEXT,content TEXT NOT NULL,PRIMARY KEY(bot,path))""")
        db.execute("CREATE TABLE IF NOT EXISTS plugin_index(id INTEGER PRIMARY KEY, payload TEXT NOT NULL)")
        row = db.execute("SELECT payload FROM plugin_index WHERE id=1").fetchone()
        if row:
            self.index = json.loads(row[0])

    def start(self):
        # One sync per host, independent of the number of connected browsers.
        def sync():
            while not self.closed.is_set():
                if (self.root / "plugin-source.json").is_file():
                    try:
                        self.refresh(True)
                    except ApiError:
                        pass  # Offline: the last index and error remain visible.
                self.closed.wait(300)
        threading.Thread(target=sync, name="plugin-catalog", daemon=True).start()

    def refresh(self, force=False):
        with self.lock:
            if not force and self.refreshed and monotonic() - self.refreshed < 300:
                return
            try:
                source = Source(self.root)
                index = source.catalog()
                with self.ws.transaction(True) as db:
                    for name, ver, raw in db.execute("SELECT name,version,meta FROM plugin_installs"):
                        entry = index.get(name, {}).get("versions", {}).get(ver)
                        if entry:
                            require({**json.loads(raw), "deprecated": entry["deprecated"]} == entry,
                                    f"{name}@{ver} 发布内容或权限变更，请使用新版本号", 409)
                    db.execute("INSERT OR REPLACE INTO plugin_index VALUES(1,?)", (encode(index),))
                self.index, self.source, self.problem = index, source, None
            except (OSError, ValueError, ApiError) as exc:
                self.problem = str(exc) if isinstance(exc, ApiError) else "插件源不可用"
                if force:
                    raise ApiError(self.problem, 502) from exc
            finally:
                self.refreshed = monotonic()

    def install(self, payload):
        name = match(payload.get("name"), NAME, "插件")
        ver = match(payload.get("version"), VERSION, "版本")
        with self.lock:
            self.refresh()
            require(not self.problem, self.problem, 502)
            meta = self.index.get(name, {}).get("versions", {}).get(ver)
            require(meta, "仓库中没有该版本", 404)
            require(compatible(meta), "宿主版本或隔离运行时不满足要求", 409)
            try:
                raw = self.source.download(meta)
            except OSError as exc:
                raise ApiError("无法下载该版本", 502) from exc
            require(compatible(meta, parse(raw)), "该语言的隔离运行时不可用", 409)
            with self.ws.transaction(True) as db:
                prior = db.execute("SELECT meta FROM plugin_installs WHERE name=? AND version=?", (name, ver)).fetchone()
                require(not prior or {**json.loads(prior[0]), "deprecated": meta["deprecated"]} == meta,
                        "同名版本不可覆盖", 409)
                db.execute("INSERT OR REPLACE INTO plugin_blobs VALUES(?,?)", (meta["sha256"], raw))
                db.execute("INSERT OR IGNORE INTO plugin_installs VALUES(?,?,?)", (name, ver, encode(meta)))
                self.package(db, name, ver)

    @staticmethod
    def package(db, name, ver):
        row = db.execute("""SELECT meta,raw FROM plugin_installs JOIN plugin_blobs
            ON sha=json_extract(meta,'$.sha256') WHERE name=? AND version=?""", (name, ver)).fetchone()
        require(row, f"{name}@{ver} 尚未部署", 409)
        meta, raw = json.loads(row[0]), row[1]
        require(sha256(raw).hexdigest() == meta["sha256"] and len(raw) == meta["size"], "已部署的插件校验失败", 409)
        plugin = parse(raw)
        require(compatible(meta, plugin), "宿主或隔离运行时不匹配", 409)
        return meta, plugin

    @staticmethod
    def available(db, bot):
        return [name + "@" + version for name, version in db.execute("""
            SELECT name,json_extract(payload,'$.version') FROM plugin_grants
            WHERE bot=? AND json_extract(payload,'$.enabled')=1 ORDER BY name""", (bot,))]

    @staticmethod
    def tool_name(name, action=""):
        raw = "plugin__" + name.replace("-", "_") + "__" + (action or "run").replace("-", "_")
        if len(raw) <= 64:
            return raw
        return raw[:55] + "__" + sha1(raw.encode()).hexdigest()[:8]

    def _tool_definition(self, meta, action, definition):
        label = f"{meta['name']}@{meta['version']}" + (f"/{action}" if action else "")
        description = str(meta.get("description") or "").strip()
        text = f"插件 {label}" + (f"：{description}" if description else "")
        return {
            "type": "function",
            "function": {
                "name": self.tool_name(meta["name"], action),
                "description": text[:1000],
                "parameters": definition["input"],
            },
        }

    def bot_tools(self, db, bot_id):
        """Enabled plugin actions are first-class Bot tools, not only path nodes."""
        tools = []
        rows = db.execute("""SELECT name,json_extract(payload,'$.version') FROM plugin_grants
            WHERE bot=? AND json_extract(payload,'$.enabled')=1 ORDER BY name""", (bot_id,)).fetchall()
        for name, version in rows:
            try:
                meta, plugin = self.enabled_package(db, bot_id, name, version)
            except ApiError:
                continue
            if "actions" in plugin:
                for action, definition in plugin["actions"].items():
                    tools.append(self._tool_definition({**meta, "action": action}, action, definition))
            elif meta.get("kind") != "skill":
                tools.append(self._tool_definition(meta, "", plugin))
        return tools

    def resolve_tool(self, db, bot_id, tool_name):
        rows = db.execute("""SELECT name,json_extract(payload,'$.version') FROM plugin_grants
            WHERE bot=? AND json_extract(payload,'$.enabled')=1 ORDER BY name""", (bot_id,)).fetchall()
        for name, version in rows:
            try:
                meta, plugin = self.enabled_package(db, bot_id, name, version)
            except ApiError:
                continue
            if "actions" in plugin:
                for action, definition in plugin["actions"].items():
                    if self.tool_name(name, action) == tool_name:
                        return name, version, action, {
                            **meta, "action": action, "permissions": definition["permissions"],
                        }, definition
            elif meta.get("kind") != "skill" and self.tool_name(name) == tool_name:
                return name, version, "", meta, plugin
        raise ApiError("插件工具不存在或当前 Bot 未启用", 404)

    @staticmethod
    def grant(db, bot, name):
        row = db.execute("SELECT payload FROM plugin_grants WHERE bot=? AND name=?", (bot, name)).fetchone()
        return json.loads(row[0]) if row else None

    @staticmethod
    def save(db, grant):
        db.execute("INSERT OR REPLACE INTO plugin_grants VALUES(?,?,?)",
                   (grant["bot_id"], grant["name"], encode(grant)))

    def configure(self, payload):
        name = match(payload.get("name"), NAME, "插件")
        bot = match(payload.get("bot_id"), r"[\w-]+", "Bot")
        enabled = boolean(payload.get("enabled"), "启用")
        with self.ws.transaction(True) as db:
            find(self.ws.read_workspace(db)["bots"], bot, "Bot")
            old = self.grant(db, bot, name)
            if not enabled:
                if old:
                    self.save(db, {**old, "enabled": False, "trial": False, "previous": None})
                return
            ver = match(payload.get("version"), VERSION, "版本")
            meta, _ = self.package(db, name, ver)
            require(payload.get("confirmed") is True and payload.get("permissions") == meta["permissions"],
                    "请核对并确认此版本的全部权限", 403)
            if old and old["enabled"] and old["version"] == ver:
                return
            previous = old["version"] if old and old["enabled"] and old["version"] != ver else None
            self.save(db, dict(bot_id=bot, name=name, version=ver, enabled=True, permissions=meta["permissions"],
                               previous=previous, trial=bool(previous), warning=None))

    def enabled_package(self, db, bot, name, ver):
        g = self.grant(db, bot, name)
        require(g and g["enabled"], f"当前 Bot 未启用 {name}", 403)
        require(not ver or g["version"] == ver, f"{name} 启用版本与指定版本不一致", 409)
        meta, plugin = self.package(db, name, g["version"])
        require(g["permissions"] == meta["permissions"], "权限不匹配，请重新授权", 403)
        current = self.index.get(name, {}).get("versions", {}).get(g["version"], {})
        return {**meta, "deprecated": current.get("deprecated", meta["deprecated"])}, plugin

    def resolve(self, db, bot, name, ver, action=""):
        meta, plugin = self.enabled_package(db, bot, name, ver)
        if "actions" in plugin:
            require(action in plugin["actions"], f"请选择 {name} 的有效动作", 409)
            definition = plugin["actions"][action]
            return {**meta, "action": action, "permissions": definition["permissions"]}, definition
        require(not action, f"{name} 没有独立动作", 409)
        return meta, plugin

    def settle(self, db, bot, meta, ok):
        g = self.grant(db, bot, meta["name"])
        if not g or not g["enabled"] or g["version"] != meta["version"] or not g["trial"]:
            return None
        g["trial"] = False
        if not ok:
            prev = g["previous"]
            try:
                old, _ = self.package(db, g["name"], prev)
                g.update(version=prev, previous=g["version"], permissions=old["permissions"])
                text = f"已回退到 {prev}"
            except ApiError:
                g["enabled"] = False
                text = "上一版不可用，已关闭"
            g["warning"] = f"{meta['name']}@{meta['version']} 首次执行失败，{text}。本次运行不会换版重试。"
        self.save(db, g)
        return g["warning"]

    def view(self):
        self.refresh()
        items = {k: {**v, "versions": dict(v["versions"])} for k, v in self.index.items()}
        warnings = [self.problem] if self.problem else []
        with self.ws.transaction() as db:
            bots = [{"id": b["id"], "name": b["name"]} for b in self.ws.read_workspace(db)["bots"]]
            grants = [json.loads(row[0]) for row in db.execute("SELECT payload FROM plugin_grants")]
            for name, ver, raw in db.execute("SELECT name,version,meta FROM plugin_installs"):
                m = json.loads(raw)
                item = items.setdefault(name, dict(name=name, latest=ver, kind=m["kind"], description="本地保留版本", versions={}))
                versions = item["versions"]
                m = versions.get(ver, m)
                try:
                    _, p = self.package(db, name, ver)
                    definitions = ({"actions": {key: {field: action[field] for field in
                                    ("input", "output", "permissions")} for key, action in p["actions"].items()}}
                                   if "actions" in p else {"input": p["input"], "output": p["output"]})
                    versions[ver] = {**m, "installed": True, **definitions}
                except ApiError as e:
                    warnings.append(f"{name}@{ver}：{e}")
                    versions[ver] = {**m, "installed": True, "compatible": False}
        items = {name: item for name, item in items.items() if not item.get("superseded_by")
                 or any(v.get("installed") for v in item["versions"].values())}
        for item in items.values():
            item["versions"] = [{"installed": False, "compatible": compatible(m), **m}
                                for m in item["versions"].values()]
        return dict(host_version=HOST, bots=bots, plugins=list(items.values()), grants=grants, warnings=warnings)
