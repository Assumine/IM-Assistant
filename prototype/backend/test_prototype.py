import base64
import gzip
import json
import sqlite3
import tempfile
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack, closing, contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Event, Lock, Thread
from urllib.error import HTTPError
from urllib.request import Request, urlopen

import group_chapters
import group_evidence
from models import ModelError, ModelTransientError, Models, validate_endpoint
from server import LocalServer
from state import ApiError, Workspace
from voting import VotingSession


def test_seed():
    from state import now

    return {
        "bots": [
            {"id": "planner", "name": "方案助手", "kind": "permanent", "group_id": None,
             "model_id": "demo-planner", "instructions": "", "device_id": "pc-work", "approval_mode": "ask",
             "capabilities": ["threads.manage", "workflows.manage", "sandbox.exec", "models.read"]},
            {"id": "reviewer", "name": "复核助手", "kind": "permanent", "group_id": None,
             "model_id": "demo-reviewer", "instructions": "", "device_id": "pc-read", "approval_mode": "auto"},
        ],
        "groups": [{"id": "welcome", "name": "原型演示群", "member_ids": ["planner", "reviewer"]}],
        "conversations": [{"id": "welcome", "kind": "group", "name": "原型演示群", "bot_id": None, "group_id": "welcome"}],
        "messages": [
            {"id": "welcome-message", "conversation_id": "welcome", "role": "system", "bot_id": None,
             "text": "这是本机演示群。可以发送消息、选择要回应的 Bot，或试用模拟执行。", "reply_to": None, "created_at": now()},
            {"id": "sample-question", "conversation_id": "welcome", "role": "user", "bot_id": None,
             "text": "如果工作 PC 暂时离线，这次报表怎么处理？", "reply_to": None, "created_at": now()},
            {"id": "sample-answer", "conversation_id": "welcome", "role": "bot", "bot_id": "planner",
             "text": "可以先在群里确认报表的日期和字段。真正需要读取原机文件时，再等工作 PC 上线。", "reply_to": "sample-question", "created_at": now()},
            {"id": "sample-review", "conversation_id": "welcome", "role": "bot", "bot_id": "reviewer",
             "text": "同意先整理输入。验收时可以用一份样例核对日期、行数和差异。", "reply_to": "sample-answer", "created_at": now()},
        ],
        "devices": [
            {"id": "sandbox", "name": "服务端沙盒（演示）", "online": True, "capability": "sandbox"},
            {"id": "pc-read", "name": "资料 PC（演示）", "online": True, "capability": "read"},
            {"id": "pc-work", "name": "工作 PC（演示）", "online": False, "capability": "write"},
        ],
        "tasks": [],
    }


@contextmanager
def running(server):
    thread = Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_port}"
    finally:
        server.shutdown()
        server.server_close()
        thread.join()


class PrototypeTests(unittest.TestCase):
    def setUp(self):
        self.resources = ExitStack()
        self.addCleanup(self.resources.close)
        self.root = Path(self.resources.enter_context(tempfile.TemporaryDirectory()))
        self.received = []
        received = self.received
        self.provider_messages = []
        responses = self.provider_messages

        class Provider(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                received.append((self.path, json.loads(self.rfile.read(int(self.headers["Content-Length"])))))
                message = responses.pop(0) if responses else {"content": "model response"}
                if callable(message):
                    return message(self)
                self.send_response(200)
                self.end_headers()
                self.wfile.write(json.dumps({"choices": [{"message": message}]}).encode())

            def do_GET(self):
                received.append((self.path, None))
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(b'{"data":[{"id":"configured-model"},{"id":"second-model"}]}')

        provider = self.resources.enter_context(running(ThreadingHTTPServer(("127.0.0.1", 0), Provider)))
        self.provider = provider
        config_path = self.root / "models.json"
        config_path.write_text(json.dumps({"models": [
            {"id": "live-model", "name": "Test", "base_url": provider + "/v1", "model": "example-model"}
        ]}), encoding="utf-8")
        self.models = Models(config_path, include_demo_models=True)
        self.database = self.root / "workspace.sqlite"
        self.seed_data = test_seed()
        self.workspace = Workspace(self.database, self.models, seed_data=self.seed_data)
        self.base = self.resources.enter_context(running(LocalServer(0, self.workspace, None)))

    def call(self, method, path, body=None, expected=200, headers=None):
        request = Request(self.base + path, data=json.dumps(body).encode() if body is not None else None,
                          headers={"Content-Type": "application/json", **(headers or {})}, method=method)
        try:
            response = urlopen(request, timeout=3)
        except HTTPError as error:
            response = error
        with response:
            self.assertEqual(response.status, expected)
            return json.loads(response.read())

    def send(self, conversation, text, **options):
        return self.call("POST", f"/api/conversations/{conversation}/messages", {"text": text, **options})

    def test_blank_workspace_has_no_demo_data_and_accepts_an_unconfigured_bot(self):
        database = self.root / "blank.sqlite"
        models = Models(self.root / "models.json")
        workspace = Workspace(database, models)
        snapshot = workspace.snapshot()
        for name in ("bots", "groups", "conversations", "messages", "devices", "tasks"):
            with self.subTest(name=name):
                self.assertEqual(snapshot[name], [])
        self.assertEqual([item["id"] for item in snapshot["models"]], ["live-model"])
        self.assertTrue(all(not item["demo"] for item in snapshot["models"]))
        bot = workspace.create_bot({"name": "New Bot"})
        self.assertIsNone(bot["model_id"])
        updated = workspace.update_bot(bot["id"], {"avatar_color": "violet", "avatar_shape": "squircle"})
        self.assertEqual((updated["avatar_color"], updated["avatar_shape"]), ("violet", "squircle"))
        self.assertEqual(workspace.snapshot()["bots"][0]["name"], "New Bot")

    def test_promotion_preserves_membership_but_private_context_stays_separate(self):
        group = self.call("POST", "/api/groups", {"name": "新群"})
        bot = self.call("POST", "/api/bots", {"name": "测试", "kind": "temporary", "group_id": group["id"], "model_id": "live-model"})
        bot_id = bot["id"]
        self.call("POST", f"/api/bots/{bot_id}/direct", {}, expected=400)
        sent = self.send(group["id"], "群内线索", invoke_bots=True)
        self.assertEqual(sent["replies"][0]["text"], "model response")
        self.assertEqual(self.received[-1][0], "/v1/chat/completions")
        self.assertEqual(self.received[-1][1]["model"], "example-model")
        self.call("POST", f"/api/bots/{bot_id}/promote", {})
        direct = self.call("POST", f"/api/bots/{bot_id}/direct", {})
        self.assertEqual(self.call("POST", f"/api/bots/{bot_id}/direct", {}), direct)
        private = self.send(direct["id"], "新的私聊")
        self.assertEqual([reply["bot_id"] for reply in private["replies"]], [bot_id])
        self.assertNotIn("群内线索", str(self.received[-1]))
        self.call("POST", f"/api/conversations/{direct['id']}/messages",
                  {"text": "跨会话尝试", "reply_to": sent["message"]["id"]}, expected=400)
        stored = Workspace(self.database, self.models).snapshot()
        self.assertIn(bot_id, next(row for row in stored["groups"] if row["id"] == group["id"])["member_ids"])

    def test_explicit_round_respects_member_order(self):
        plain = self.send("welcome", "先保存")
        self.assertEqual(plain["replies"], [])
        replies = self.send("welcome", "请两位评估", invoke_bots=True, bot_ids=["reviewer", "planner"])["replies"]
        self.assertEqual([reply["bot_id"] for reply in replies], ["planner", "reviewer"])
        self.assertIn("方案助手", replies[1]["text"])
        self.assertEqual(self.call("GET", "/api/state", expected=403, headers={"Origin": "https://example.test"}).keys(), {"error"})

    def test_mentioned_bot_has_its_own_identity_despite_dominant_peer_and_wrong_old_reply(self):
        self.workspace.update_bot("planner", {"name": "DeepSeek", "model_id": "live-model"})
        self.workspace.update_bot("reviewer", {"name": "MiniMax", "model_id": "live-model"})
        with self.workspace.transaction(write=True) as db:
            for _ in range(13):
                self.workspace.append(db, "welcome", "user", "@DeepSeek 继续")
                cited = self.workspace.append(db, "welcome", "bot", "我是 DeepSeek", "planner")
            self.workspace.append(db, "welcome", "bot", "我是 DeepSeek，应该由 MiniMax 来做", "reviewer")
        result = self.send("welcome", "@MiniMax 设计一个方案", invoke_bots=True, bot_ids=["reviewer"],
                           reply_to=cited["id"])
        self.assertEqual([r["bot_id"] for r in result["replies"]], ["reviewer"])
        self.assertEqual(len(self.received), 1)
        system, request = self.received[0][1]["messages"]
        identity = json.dumps({"bot_id": "reviewer", "name": "MiniMax"}, ensure_ascii=False)
        self.assertIn("[本轮群聊身份] 你是 " + identity, system["content"])
        self.assertIn("用户本轮点名的成员包括你：[" + identity + "]", system["content"])
        self.assertEqual(request["role"], "user")
        transcript, quote, speaker, task = request["content"].split("\n\n")
        records = json.loads(transcript.split("\n", 1)[1])
        self.assertEqual(records[-1]["bot_id"], "reviewer")
        self.assertEqual(records[-2]["name"], "DeepSeek")
        self.assertEqual(json.loads(quote.split("\n", 1)[1])["bot_id"], "planner")
        self.assertEqual(speaker, "[本轮回答者] " + json.dumps(json.loads(identity), ensure_ascii=False, separators=(",", ":")))
        self.assertEqual(task, "[本轮用户消息]\n@MiniMax 设计一个方案")

    def test_group_context_replays_old_constraints_and_resolves_their_original_sources(self):
        with self.workspace.transaction(write=True) as db:
            old = self.workspace.append(db, "welcome", "user", "离线运行时，文件只能留在原机。")
            historical = self.workspace.append(db, "welcome", "user", "证据检索校验需要保留原始凭证。")
            for n in range(35):
                self.workspace.append(db, "welcome", "user", f"例行进度通知 {n}")
        url = "/api/groups/welcome/context/items"
        with self.workspace.transaction(write=True) as db:
            chapter = group_chapters.seal(db, "welcome", "证据检索校验")
        body = {"kind": "constraint", "source_message_id": old["id"], "text": "文件只能留在原机"}
        initial = self.call("POST", url, body)["item"]
        self.assertEqual(self.call("POST", url, body)["item"]["id"], initial["id"])
        self.assertEqual(self.call("GET", "/api/groups/welcome/context/sources/" + old["id"])["source"]["text"], old["text"])
        self.call("POST", url, {**body, "text": "允许传输"}, expected=400)
        other = self.call("POST", "/api/groups", {"name": "另一个群"})["id"]
        self.call("POST", f"/api/groups/{other}/context/items", body, expected=404)
        self.call("GET", f"/api/groups/{other}/context/sources/{old['id']}", expected=404)
        captured = []

        def model(bot, history, tools, execute, instructions_extra="", should_stop=None):
            captured.append(Models.chat_messages(history)[-1]["content"])
            if len(captured) == 1:
                result = execute("group_chapter_search", {"query": "证据检索校验"})
                self.assertEqual(result["chapters"][0]["id"], chapter["id"])
                original = execute("group_chapter_read", {"chapter_id": chapter["id"], "message_id": historical["id"]})
                self.assertEqual(original["text"], historical["text"])
            return "收到"

        self.models.respond_with_tools = model
        self.send("welcome", "按之前说的，证据检索校验要怎么做？", invoke_bots=True, bot_ids=["planner"])
        self.assertIn(initial["id"], captured[-1])
        self.assertIn(body["text"], captured[-1])
        self.assertNotIn(historical["id"], captured[-1])
        self.assertNotIn(historical["text"], captured[-1])
        with self.workspace.transaction(write=True) as db:
            newer = self.workspace.append(db, "welcome", "user", "离线运行允许导出脱敏副本。")
        replacement = self.call("POST", url, {**body, "source_message_id": newer["id"], "text": newer["text"],
                                               "replaces_id": initial["id"]})["item"]
        self.call("POST", url, {**body, "replaces_id": initial["id"]}, expected=409)
        self.send("welcome", "按之前的离线运行约束继续", invoke_bots=True, bot_ids=["planner"])
        self.assertIn(newer["text"], captured[-1])
        self.assertNotIn(body["text"], captured[-1])
        self.assertEqual(self.call("DELETE", url + "/" + replacement["id"])["item"]["status"], "revoked")
        with self.workspace.transaction(write=True) as db:
            db.execute("DELETE FROM messages WHERE id=?", (old["id"],))
        ids = {item["id"] for item in self.call("GET", url)["items"]}
        self.assertNotIn(initial["id"], ids)

    def test_group_summary_settings_control_worker_and_recent_history(self):
        url = "/api/settings/group-summary"
        default = {"enabled": True, "model_id": None, "recent_rounds": 10, "batch_rounds": 10}
        self.assertEqual(self.call("GET", url)["settings"], default)
        for invalid in ({"enabled": 1}, {"model_id": "missing"}, {"recent_rounds": True},
                        {"batch_rounds": 51}, {"unknown": 1}):
            self.call("PATCH", url, invalid, expected=400)
        self.assertEqual(self.call("GET", url)["settings"], default)
        settings = {"enabled": False, "model_id": "live-model", "recent_rounds": 2, "batch_rounds": 3}
        self.assertEqual(self.call("PATCH", url, settings)["settings"], settings)
        room = self.call("POST", "/api/groups", {"name": "总结设置测试"})["id"]
        self.call("POST", f"/api/groups/{room}/members", {"bot_id": "planner"})
        with self.workspace.transaction(write=True) as db:
            for turn in range(5):
                self.workspace.append(db, room, "user", f"第{turn}轮")
            self.assertIsNone(group_chapters.seal(db, room, event_key="vote:paused"))
        sent = []
        self.models.proposal_action = lambda bot, prompt, timeout: (
            sent.append(bot["model_id"]) or '{"title":"测试摘要","summary":"已记录关键要求。"}')
        self.assertFalse(self.workspace.chapters.process_one())
        self.assertEqual(sent, [])
        restarted = Workspace(self.database, self.models)
        self.assertEqual(restarted.get_group_summary_settings()["settings"], settings)
        self.assertTrue(self.call("PATCH", url, {"enabled": True})["settings"]["enabled"])
        self.assertTrue(restarted.chapters.process_one())
        self.assertFalse(restarted.chapters.process_one())
        self.assertEqual(sent, ["live-model"])

        def capture(bot, history, tools, execute, instructions_extra="", should_stop=None):
            prior = [row["content"] for row in history[:-1] if row["origin"] == "user"]
            self.assertEqual(prior, ["第3轮", "第4轮"])
            return "收到"

        self.models.respond_with_tools = capture
        self.send(room, "继续", invoke_bots=True, bot_ids=["planner"])
        self.call("PATCH", url, {"enabled": False})
        with self.workspace.transaction() as db:
            saved, = group_chapters.directory(db, room)
            self.assertEqual(saved["summary"], "已记录关键要求。")

    def test_group_chapters_roll_automatically_keep_ten_rounds_and_summarize_once(self):
        self.workspace.update_bot("planner", {"model_id": "live-model"})
        with self.workspace.transaction(write=True) as db:
            for n in range(22):
                request = self.workspace.append(db, "welcome", "user", f"第{n:02}轮请求")
                for peer in range(4):
                    self.workspace.append(db, "welcome", "bot", f"第{n:02}轮回复{peer}" + "甲" * 1450,
                                          "planner", request["id"])
        self.assertEqual(self.call("GET", "/api/groups/welcome/chapters", expected=404)["error"], "找不到此接口")
        sent_to_summary = []
        self.models.proposal_action = lambda bot, prompt, timeout: (
            sent_to_summary.append(prompt) or '{"title":"推进任务","summary":"梳理执行与验收。"}')
        self.assertTrue(self.workspace.chapters.process_one())
        self.assertFalse(self.workspace.chapters.process_one())
        self.assertEqual(len(sent_to_summary), 1)
        with self.workspace.transaction() as db:
            chapter, = group_chapters.directory(db, "welcome")
            self.assertEqual((chapter["title"], chapter["status"]), ("推进任务", "ready"))
            first = group_chapters.original_page(db, "welcome", chapter["id"])
            second = group_chapters.original_page(db, "welcome", chapter["id"], first["next_after"])
            self.assertEqual(len(first["messages"]), 20)
            self.assertGreater(second["messages"][0]["sequence"], first["messages"][-1]["sequence"])

        def capture(bot, history, tools, execute, instructions_extra="", should_stop=None):
            message, = Models.chat_messages(history)
            transcript = message["content"].split("\n\n", 1)[0]
            rows = json.loads(transcript.split("\n", 1)[1])
            self.assertLessEqual(len(rows), 50)
            self.assertTrue(any(row.get("id", "").startswith("message:") for row in rows))
            self.assertTrue(rows[-1]["text"].endswith("甲" * 1450))
            self.assertIn("推进任务", message["content"])
            self.assertNotIn("推进任务", instructions_extra)
            self.assertIn(chapter["id"], str(execute("group_chapter_search", {"query": "执行与验收"})))
            return "收到"

        self.models.respond_with_tools = capture
        self.send("welcome", "按此前的执行与验收规则继续", invoke_bots=True, bot_ids=["planner"])

    def test_late_reply_is_discoverable_through_archived_round_and_directory(self):
        with self.workspace.transaction(write=True) as db:
            question = self.workspace.append(db, "welcome", "user", "需要确认回滚线")
            group_evidence.start(db, question["id"], ["planner"])
            chapter = group_chapters.seal(db, "welcome")
            cid = chapter["id"]
            closed_before = chapter["end_sequence"] + 1
            entry, = group_chapters.model_directory(db, "welcome", 0, closed_before, "")["chapters"]
            self.assertEqual(entry["provisional_rounds"], 1)
            self.assertEqual(entry["supplements"], [])
            reply = self.workspace.append(db, "welcome", "bot", "决定采用回滚线甲", "planner", question["id"])
            group_evidence.finish(db, question["id"])
            before = reply["sequence"] + 1
            entry, = group_chapters.model_directory(db, "welcome", 0, before, "")["chapters"]
            self.assertEqual(entry["provisional_rounds"], 0)
            self.assertEqual(entry["supplements"][0]["id"], "message:" + reply["id"])
            view = group_chapters.read_for_model(db, "welcome", {"chapter_id": "round:" + question["id"]}, 0, before)
            self.assertEqual(view["status"], "sealed")
            self.assertEqual(view["replies"][0]["id"], "message:" + reply["id"])
            self.assertEqual(entry["end_sequence"], chapter["end_sequence"])
            self.assertEqual(group_chapters.model_directory(db, "welcome", 0, before, "虚构条目ZZZ",
                             chapter_id=cid)["chapters"], [])

    def test_evidence_utf8_offsets_and_source_invalidation(self):
        with self.workspace.transaction(write=True) as db:
            message = self.workspace.append(db, "welcome", "user", "😀原文。决定采用甲")
            chapter = group_chapters.seal(db, "welcome")
            before = chapter["end_sequence"] + 1
            hit, = group_chapters.model_directory(db, "welcome", 0, before, "决定采用甲",
                    start_sequence=message["sequence"], end_sequence=message["sequence"])["chapters"]
            ref = hit["source"]
            raw = message["text"].encode()
            self.assertEqual(raw[ref["start_byte"]:ref["end_byte"]].decode(), hit["match_excerpt"])
            self.assertEqual(group_evidence.source_status(db, "welcome", ref, 0, before), "valid")
            index = group_chapters.read_for_model(db, "welcome", {"chapter_id": chapter["id"], "evidence_after": 0}, 0, before)
            self.assertTrue(any(item["source"]["message_id"] == message["id"] for item in index["evidence"]))
            db.execute("UPDATE group_chapters SET status='ready',summary='旧引文' WHERE id=?", (chapter["id"],))
            db.execute("UPDATE messages SET payload=json_set(payload,'$.text','改过') WHERE id=?", (message["id"],))
            self.assertEqual(group_evidence.source_status(db, "welcome", ref, 0, before), "changed")
            entry, = group_chapters.directory(db, "welcome")
            self.assertEqual(entry["summary"], "")
            db.execute("DELETE FROM messages WHERE id=?", (message["id"],))
            self.assertEqual(group_evidence.source_status(db, "welcome", ref, 0, before), "deleted")

    def test_group_context_budget_keeps_current_and_points_to_oversized_history(self):
        from models import GROUP_CONTEXT_LIMIT
        record = {"origin": "bot", "speaker_id": "planner", "speaker": "方案助手",
                  "phase": "历史", "message_id": "large", "content": "长" * 20000}
        request = {"group_turn": {"bot_id": "reviewer"}, "chapter_mode": True, "context_budget": True,
                   "content": "新的问题"}
        message, = Models.chat_messages([record, request])
        self.assertIn("message:large", message["content"])
        self.assertTrue(message["content"].endswith("新的问题"))
        self.assertLess(len(message["content"].encode()), GROUP_CONTEXT_LIMIT)
        with self.assertRaisesRegex(ModelError, "当前消息|本轮消息"):
            Models.chat_messages([{**request, "content": "长" * 20000}])

    def test_chapter_retries_transient_summary_once_and_publishes_only_success(self):
        self.workspace.update_bot("planner", {"model_id": "live-model"})
        with self.workspace.transaction(write=True) as db:
            group_chapters.seal(db, "welcome")
        attempts = []

        def summarize(*args):
            attempts.append(args)
            if len(attempts) == 1:
                raise ModelTransientError("temporary")
            return '{"title":"找到记录","summary":"确认条件。"}'

        self.models.proposal_action = summarize
        self.assertTrue(self.workspace.chapters.process_one())
        self.assertFalse(self.workspace.chapters.process_one())
        with self.workspace.transaction() as db:
            self.assertEqual(db.execute("SELECT status,attempts,summary FROM group_chapters").fetchall(),
                             [("ready", 2, "确认条件。")])
        self.assertEqual(len(attempts), 2)

    def test_failed_group_chapter_pages_and_message_continuations_preserve_originals(self):
        with self.workspace.transaction(write=True) as db:
            for n in range(12):
                self.workspace.append(db, "welcome", "system", "系统事件")
                self.workspace.append(db, "welcome", "user", f"原文 {n}" + "段" * 5200)
            chapter = group_chapters.seal(db, "welcome")
            db.execute("UPDATE group_chapters SET status='failed' WHERE id=?", (chapter["id"],))
            before = chapter["end_sequence"] + 1
            expected = db.execute("""SELECT id, sequence, json_extract(payload,'$.text') FROM messages
                                     WHERE conversation_id='welcome' AND role IN ('user','bot')
                                     ORDER BY sequence""").fetchall()
            entry, = group_chapters.model_directory(db, "welcome", 0, before, "")["chapters"]
            self.assertEqual(entry["error"]["code"], "unknown")
            self.assertEqual(entry["message_count"], len(expected))
            self.assertEqual(entry["page_count"], 2)
            next_page, found = {"chapter_id": chapter["id"]}, []
            while next_page:
                page = group_chapters.read_for_model(db, "welcome", next_page, 0, before)
                next_page = page["next_page"]
                for msg in page["messages"]:
                    text, continuation = msg["text"], msg.get("continuation")
                    while continuation:
                        part = group_chapters.read_for_model(db, "welcome", continuation, 0, before)
                        text += part["text"]
                        continuation = part["continuation"]
                    found.append((msg["id"], msg["sequence"], text))
            self.assertEqual(found, [tuple(row) for row in expected])
            with self.assertRaisesRegex(ApiError, "必须传 message_id"):
                group_chapters.read_for_model(db, "welcome", {"chapter_id": chapter["id"], "offset": 1400}, 0, before)
            with self.assertRaises(ApiError):
                group_chapters.read_for_model(db, "welcome", {"chapter_id": chapter["id"]}, 0, before - 1)

    def test_group_chapter_records_summary_failure_and_searches_originals_within_bounds(self):
        self.workspace.update_bot("planner", {"model_id": "live-model"})
        self.models.proposal_action = lambda *_: "摘要缺少 JSON 字段"
        with self.workspace.transaction(write=True) as db:
            msg = self.workspace.append(db, "welcome", "user", "甲" * 450 + "部署回滚阈值")
            chapter = group_chapters.seal(db, "welcome", "部署回滚阈值")
            later = self.workspace.append(db, "welcome", "user", "部署回滚阈值更新")
        self.assertTrue(self.workspace.chapters.process_one())
        with self.workspace.transaction() as db:
            before = later["sequence"] + 1
            rows = group_chapters.model_directory(db, "welcome", 0, before, "部署回滚阈值")["chapters"]
            self.assertEqual(rows[0]["error"]["code"], "invalid_summary")
            scoped, = group_chapters.model_directory(db, "welcome", 0, before, "部署回滚阈值",
                                                      chapter_id=chapter["id"])["chapters"]
            self.assertEqual(scoped["id"], "message:" + msg["id"])
            self.assertIn("部署回滚阈值", scoped["match_excerpt"])
            self.assertEqual(group_chapters.model_directory(db, "welcome", 0, before, "部署回滚阈值",
                             start_sequence=later["sequence"], end_sequence=later["sequence"])["chapters"][0]["id"],
                             "message:" + later["id"])
            self.assertEqual(group_chapters.model_directory(db, "welcome", msg["sequence"], before,
                             "部署回滚阈值", end_sequence=msg["sequence"]), {"chapters": []})
            with self.assertRaises(ApiError):
                group_chapters.model_directory(db, "other", 0, before, "部署回滚阈值", chapter_id=chapter["id"])

    def test_finished_vote_closes_a_chapter_once(self):
        bots = [{"id": name, "name": name, "model_id": "live-model"} for name in ("a", "b", "c", "d")]
        vote = VotingSession.create("welcome", "历史章节议题", bots, 60, time.time())
        with self.workspace.transaction(write=True) as db:
            db.execute("INSERT INTO voting_sessions VALUES (?,?,?,?)",
                       (vote.d["id"], "welcome", "running", json.dumps(vote.d)))
            vote.d.update(status="complete", phase="complete", deadline=None)
            self.workspace.voting.save(db, vote)
            self.workspace.append(db, "welcome", "user", "随后开始的新话题。")
            self.workspace.voting.save(db, vote)
        with self.workspace.transaction(write=True) as db:
            chapter, = group_chapters.directory(db, "welcome")
            self.assertEqual(chapter["title"], "历史章节议题")
            next_chapter = group_chapters.seal(db, "welcome")
            self.assertGreater(next_chapter["start_sequence"], chapter["end_sequence"])


    def test_group_model_history_uses_excerpts_without_altering_current_request(self):
        def record(text, phase="历史"):
            return {"origin": "bot", "speaker_id": "planner", "speaker": "方案助手",
                    "phase": phase, "content": text}
        older = "最早要求" + "前史" * 1000 + "结尾约束"
        recent = "近期上下文" + "正文" * 200
        latest = "上一位观点" * 900
        request = "当前用户原文" * 900
        quote = {"role": "user", "text": "用户明确引用的文字"}
        source = {"group_turn": {"bot_id": "reviewer"}, "content": request, "quote": quote}
        history = [record(older), *[record(recent) for _ in range(4)], record(latest, "本轮已发言"), source]
        message, = Models.chat_messages(history)
        transcript, quotation, _, task = message["content"].split("\n\n")
        records = json.loads(transcript.split("\n", 1)[1])
        self.assertTrue(records[0]["excerpt"])
        self.assertEqual(len(records[0]["text"]), 180)
        self.assertTrue(records[0]["text"].endswith("结尾约束"))
        self.assertEqual(records[4]["text"], recent)
        self.assertEqual(records[-1]["text"], latest)
        self.assertEqual(json.loads(quotation.split("\n", 1)[1]), quote)
        self.assertEqual(task.split("\n", 1)[1], request)
        self.assertEqual(history[0]["content"], older)

    def test_only_discussion_shows_prior_speaker_and_keeps_original_request_last(self):
        for key in ("planner", "reviewer"):
            self.workspace.update_bot(key, {"model_id": "live-model"})
        for sequential in (False, True):
            with self.subTest(discussion=sequential):
                self.received.clear()
                # Hold the second reader until the first response has actually been
                # committed, even for a parallel round.
                committed = Event()
                original = self.workspace.respond

                def ordered(conversation_id, bot, *args, **kwargs):
                    if bot["id"] == "reviewer":
                        self.assertTrue(committed.wait(2))
                    result = original(conversation_id, bot, *args, **kwargs)
                    committed.set()
                    return result

                self.workspace.respond = ordered
                try:
                    marker = "第一位本轮意见" + str(sequential)
                    self.provider_messages.extend([{"content": marker}, {"content": "后一位回答"}])
                    self.workspace.send("welcome", {"text": "请设计方案", "invoke_bots": True,
                                                    "discussion": sequential})
                finally:
                    self.workspace.respond = original
                self.assertEqual(len(self.received), 2)
                first, second = [body["messages"] for _, body in self.received]
                for messages, name in [(first, "方案助手"), (second, "复核助手")]:
                    self.assertIn(name, messages[0]["content"])
                    self.assertTrue(messages[-1]["content"].endswith("[本轮用户消息]\n请设计方案"))
                self.assertEqual(marker in second[-1]["content"], sequential)
                self.assertEqual("本轮已发言" in second[-1]["content"], sequential)

    def test_model_requests_receive_only_the_current_group_id(self):
        bot_id = self.call("POST", "/api/bots", {"name": "测试 Bot", "model_id": "live-model"})["id"]
        first = self.call("POST", "/api/groups", {"name": "第一群"})["id"]
        second = self.call("POST", "/api/groups", {"name": "第二群"})["id"]
        for current, other in ((first, second), (second, first)):
            self.call("POST", f"/api/groups/{current}/members", {"bot_id": bot_id})
            self.send(current, "当前群的 group_id 是什么？", invoke_bots=True, bot_ids=[bot_id])
            system = self.received[-1][1]["messages"][0]["content"]
            self.assertIn(json.dumps({"group_id": current, "conversation_id": current}), system)
            self.assertNotIn(other, system)

        direct = self.call("POST", f"/api/bots/{bot_id}/direct", {})["id"]
        self.send(direct, "现在在哪个会话？")
        system = self.received[-1][1]["messages"][0]["content"]
        self.assertNotIn("group_id", system)
        self.assertNotIn(first, system)
        self.assertNotIn(second, system)

    def test_research_http_model_plans_executes_reviews_and_delivers_once(self):
        for module in ("threads", "workflows"):
            self.call("POST", "/api/module-grants/" + module, {"approved": True})
        bot = self.call("POST", "/api/bots", {"name": "物流复核", "model_id": "live-model",
                                              "research_enabled": True, "capabilities": []})
        chat = self.call("POST", f"/api/bots/{bot['id']}/direct", {})["id"]

        def tool_call(name, args):
            return {"role": "assistant", "content": None, "tool_calls": [
                {"type": "function", "id": name, "function": {"name": name, "arguments": json.dumps(args)}}]}

        self.provider_messages.extend([
            tool_call("research_paths", {}),
            tool_call("research_start", {"goal": "清点", "plan": ["核对记录"], "acceptance": "给出数量",
                                         "input": "数量", "method": "提取{{input}}", "title": "箱数提取"}),
            {"content": "23 箱"},
            {"content": json.dumps({"approved": True, "summary": "共 23 箱", "evidence": ["23 箱"]})},
        ])
        key = "research-http-0001"
        for _ in range(2):
            self.send(chat, "请研究记录中的数量，今天到货 23 箱", message_id=key)
        for _ in range(100):
            state = self.call("GET", "/api/state")
            if state["tasks"] and state["tasks"][0]["status"] in ("completed", "failed"):
                break
            time.sleep(0.03)
        self.assertEqual([t["status"] for t in state["tasks"]], ["completed"])
        replies = [m for m in state["messages"] if m["reply_to"] == key]
        self.assertEqual([m["conversation_id"] for m in replies], [chat, chat])
        self.assertIn("已开始研究", replies[0]["text"])
        self.assertIn("共 23 箱", replies[1]["text"])
        self.assertEqual(len(self.received), 4)
        for i, (_, body) in enumerate(self.received):
            tools = {t["function"]["name"] for t in body.get("tools", [])}
            self.assertEqual(tools, {"research_paths", "research_start"} if i < 2 else set())
        self.assertIn("提取数量", self.received[2][1]["messages"][-1]["content"])

    def test_message_reactions_persist_and_can_be_retried(self):
        message_id = self.send("welcome", "保存回应")["message"]["id"]
        path = f"/api/messages/{message_id}/reactions"
        added = self.call("PATCH", path, {"emoji": "👍", "reacted": True})
        self.assertEqual(added, {"reactions": [{"emoji": "👍", "count": 1, "reacted": True}]})
        self.assertEqual(self.call("PATCH", path, {"emoji": "👍", "reacted": True}), added)
        self.call("PATCH", path, {"emoji": "👀", "reacted": True})
        self.call("PATCH", path, {"emoji": [], "reacted": True}, expected=400)
        self.call("PATCH", path, {"emoji": "🎉", "reacted": 1}, expected=400)
        removed = self.call("PATCH", path, {"emoji": "👍", "reacted": False})
        self.assertEqual(removed, {"reactions": [{"emoji": "👀", "count": 1, "reacted": True}]})
        self.assertEqual(self.call("PATCH", path, {"emoji": "👍", "reacted": False}), removed)
        reloaded = Workspace(self.database, self.models).snapshot()
        saved = next(message for message in reloaded["messages"] if message["id"] == message_id)
        self.assertEqual(saved["reactions"], removed["reactions"])

    def test_message_feed_catches_up_in_order_and_keeps_conversations_separate(self):
        after = self.call("GET", "/api/state")["message_cursor"]
        first = self.send("welcome", "第一条")["message"]
        private = self.call("POST", "/api/bots/planner/direct", {})
        second = self.send(private["id"], "私聊一条", invoke_bots=False)["message"]
        third = self.send("welcome", "第二条", reply_to=first["id"])["message"]

        page = self.call("GET", f"/api/messages?after={after}&limit=2")
        self.assertEqual(page, {"messages": [first, second], "cursor": second["sequence"], "has_more": True})
        after = page["cursor"]
        page = self.call("GET", f"/api/messages?after={after}&limit=2")
        self.assertEqual(page, {"messages": [third], "cursor": third["sequence"], "has_more": False})
        self.assertEqual(self.call("GET", f"/api/messages?after={page['cursor']}")["messages"], [])
        self.assertEqual(self.call("GET", f"/api/conversations/{private['id']}/messages")["messages"], [second])
        for query in ("after=-1", "limit=0", "limit=201", "after=1&after=2", "after=9999999999999999999"):
            with self.subTest(query=query):
                self.call("GET", f"/api/messages?{query}", expected=400)
        self.call("GET", "/api/conversations/unknown/messages", expected=404)

    def test_compact_sync_sends_only_changed_messages_and_workspace_state(self):
        group = self.call("POST", "/api/groups", {"name": "用于删除"})
        historical = self.send(group["id"], "历史正文" * 1000)["message"]
        bootstrap = self.call("GET", "/api/state?view=sync")
        cursor, version = bootstrap["message_revision"], bootstrap["state_version"]
        self.assertIn(historical, bootstrap["messages"])

        def sync(after):
            return self.call("GET", f"/api/sync?after={after}&state_version={version}")

        self.assertEqual(sync(cursor), {"cursor": cursor, "has_more": False})
        new_message = self.send("welcome", "新消息")["message"]
        page = sync(cursor)
        self.assertEqual(page["messages"], [new_message])
        self.assertNotIn("state", page)
        self.call("PATCH", f"/api/messages/{historical['id']}/reactions", {"emoji": "👍", "reacted": True})
        changed = sync(page["cursor"])
        self.assertEqual([row["id"] for row in changed["messages"]], [historical["id"]])
        self.assertEqual(changed["messages"][0]["reactions"][0]["emoji"], "👍")
        self.call("DELETE", f"/api/groups/{group['id']}")
        deleted = sync(changed["cursor"])
        self.assertEqual(deleted["deleted"], [{"id": historical["id"], "conversation_id": group["id"]}])
        self.assertEqual(deleted["messages"], [])
        self.assertNotIn("messages", deleted["state"])
        self.assertNotIn(group["id"], [row["id"] for row in deleted["state"]["conversations"]])
        self.assertNotEqual(deleted["state_version"], version)

    def test_compact_sync_pages_and_excludes_thread_transcripts(self):
        bootstrap = self.call("GET", "/api/state?view=sync")
        version = bootstrap["state_version"]
        with self.workspace.transaction(write=True) as db:
            for index in range(102):
                self.workspace.append(db, "welcome", "user", str(index))
        path = f"/api/sync?state_version={version}&after="
        first = self.call("GET", path + str(bootstrap["message_revision"]))
        final = self.call("GET", path + str(first["cursor"]))
        self.assertTrue(first["has_more"])
        self.assertFalse(final["has_more"])
        self.assertEqual([row["text"] for row in first["messages"] + final["messages"]], [str(i) for i in range(102)])
        self.call("POST", "/api/module-grants/threads", {"approved": True})
        thread_id = self.call("POST", "/api/threads", {"text": "不进入同步状态的正文"})["taskId"]
        state = self.call("GET", path + str(final["cursor"]))["state"]
        task = next(row for row in state["tasks"] if row["id"] == thread_id)
        self.assertNotIn("threadMessages", task)
        self.assertEqual(task["threadMessageCount"], 1)
        thread_path = f"/api/threads/{thread_id}/updates?after="
        self.assertEqual(self.call("GET", thread_path + "0")["messages"][0]["text"], "不进入同步状态的正文")
        self.assertEqual(self.call("GET", thread_path + "1"), {"messages": []})

    def test_compact_bootstrap_caps_history_and_keeps_quotes_to_earlier_pages(self):
        start = self.call("GET", "/api/state?view=sync")
        with self.workspace.transaction(write=True) as db:
            old = self.workspace.append(db, "welcome", "user", "很早的消息")
            for i in range(60):
                self.workspace.append(db, "welcome", "user", f"消息 {i}")
        latest = self.send("welcome", "引用历史", reply_to=old["id"])["message"]
        bootstrap = self.call("GET", "/api/state?view=sync")
        window = [row for row in bootstrap["messages"] if row["conversation_id"] == "welcome"]
        self.assertEqual(len(window), 40)
        self.assertEqual(window[-1]["id"], latest["id"])
        self.assertEqual(window[-1]["reply_preview"]["text"], "很早的消息")
        self.assertNotIn(old["id"], [row["id"] for row in window])
        state = start["state_version"]
        changes = self.call("GET", f"/api/sync?after={start['message_revision']}&state_version={state}")
        self.assertEqual(changes["messages"][-1]["reply_preview"]["text"], "很早的消息")

        path = "/api/conversations/welcome/messages?limit=10&before="
        earlier = self.call("GET", path + str(window[0]["sequence"]))
        self.assertTrue(earlier["has_more"])
        self.assertEqual(len(earlier["messages"]), 10)
        self.assertEqual(earlier["messages"][-1]["sequence"], window[0]["sequence"] - 1)
        page = self.call("GET", path + str(earlier["cursor"]))
        self.assertLess(page["messages"][-1]["sequence"], earlier["messages"][0]["sequence"])
        self.call("GET", "/api/messages?before=10", expected=400)
        self.call("GET", path + "-1", expected=400)

    def test_fingerprinted_static_assets_are_gzipped_and_privately_cached(self):
        folder = self.root / "site"
        assets = folder / "assets"
        assets.mkdir(parents=True)
        source = b"const message = 'repeatable JavaScript';\n" * 100
        (assets / "index-Example9.js").write_bytes(source)
        (folder / "index.html").write_text("site", encoding="utf-8")
        with running(LocalServer(0, self.workspace, folder)) as url:
            path = url + "/assets/index-Example9.js"
            with urlopen(Request(path, headers={"Accept-Encoding": "br, gzip;q=0.9"})) as response:
                self.assertEqual(response.headers["Content-Encoding"], "gzip")
                self.assertEqual(response.headers["Vary"], "Accept-Encoding")
                self.assertEqual(response.headers["Cache-Control"], "private, max-age=31536000, immutable")
                compressed = response.read()
                self.assertEqual(int(response.headers["Content-Length"]), len(compressed))
                self.assertEqual(gzip.decompress(compressed), source)
            with urlopen(Request(path, headers={"Accept-Encoding": "gzip;q=0, *;q=0.8"})) as response:
                self.assertIsNone(response.headers["Content-Encoding"])
                self.assertEqual(response.read(), source)
            for route in ("/", "/api/state?view=sync"):
                with urlopen(url + route) as response:
                    self.assertEqual(response.headers["Cache-Control"], "no-store")

    def test_receive_user_message_while_bot_is_working_and_retry_once(self):
        cursor = self.call("GET", "/api/state")["message_cursor"]
        entered_model = Event()
        release_model = Event()
        calls = []

        def slow_model(bot, history, tools, execute, instructions_extra="", should_stop=None):
            calls.append(bot["id"])
            entered_model.set()
            if not release_model.wait(4):
                raise AssertionError("测试模型未释放")
            return "收到"

        self.models.respond_with_tools = slow_model
        message_id = "client-request-12345"
        options = {"message_id": message_id, "invoke_bots": True, "bot_ids": ["planner"]}
        with ThreadPoolExecutor(max_workers=2) as clients:
            sending = clients.submit(self.send, "welcome", "请确认收到", **options)
            try:
                self.assertTrue(entered_model.wait(2))
                retry = clients.submit(self.send, "welcome", "请确认收到", **options)
                first_page = self.call("GET", f"/api/messages?after={cursor}")
                self.assertEqual([message["id"] for message in first_page["messages"]], [message_id])
                too_late = self.call("POST", f"/api/conversations/welcome/messages/{message_id}/cancel-send", {}, expected=409)
                self.assertEqual(too_late["code"], "message_already_sent")
            finally:
                release_model.set()
            sent = sending.result(timeout=3)
            self.assertEqual(retry.result(timeout=3), sent)
        self.assertEqual(sent["message"]["clientNonce"], message_id)
        self.assertEqual(calls, ["planner"])
        self.assertEqual(self.call("GET", f"/api/messages?after={first_page['cursor']}")["messages"], sent["replies"])
        self.call("POST", "/api/conversations/welcome/messages", {"text": "另外一条", **options}, expected=409)
        reopened = Workspace(self.database, self.models)
        self.assertEqual(reopened.receive(cursor, 10)["messages"], [sent["message"], *sent["replies"]])
        self.assertEqual(reopened.send("welcome", {"text": "请确认收到", **options}), sent)
        self.assertEqual(calls, ["planner"])

    def test_cancelled_chat_send_is_idempotent_and_does_not_reappear(self):
        nonce = "cancelled-chat-nonce"
        cursor = self.call("GET", "/api/state")["message_cursor"]
        endpoint = f"/api/conversations/welcome/messages/{nonce}/cancel-send"
        cancelled = self.call("POST", endpoint, {})
        self.assertEqual(cancelled, {"cancelled": True, "message_id": nonce})
        self.assertEqual(self.call("POST", endpoint, {}), cancelled)
        self.call("POST", f"/api/conversations/unknown/messages/{nonce}/cancel-send", {}, expected=404)
        rejected = self.call("POST", "/api/conversations/welcome/messages",
                             {"text": "撤回后迟到", "message_id": nonce, "invoke_bots": True}, expected=409)
        self.assertEqual(rejected["code"], "message_send_cancelled")
        self.assertEqual(self.call("GET", f"/api/messages?after={cursor}")["messages"], [])
        with self.assertRaises(ApiError) as error:
            Workspace(self.database, self.models).send("welcome", {"text": "再次重试", "message_id": nonce})
        self.assertEqual(error.exception.code, "message_send_cancelled")
        private = self.call("POST", "/api/bots/planner/direct", {})["id"]
        self.assertEqual(self.send(private, "不同会话", message_id=nonce, invoke_bots=False)["message"]["id"], nonce)
        resent = self.send("welcome", "编辑后重新发出", message_id="new-chat-send-nonce")
        self.assertEqual(resent["message"]["text"], "编辑后重新发出")

    def test_cancelled_thread_send_stays_out_of_thread_history(self):
        self.call("POST", "/api/module-grants/threads", {"approved": True})
        thread = self.call("POST", "/api/threads", {"text": "初始任务"})["taskId"]
        nonce = "cancelled-thread-nonce"
        path = f"/api/threads/{thread}/messages"
        self.assertEqual(self.call("POST", f"{path}/{nonce}/cancel-send", {}), {"cancelled": True, "message_id": nonce})
        dropped = self.call("POST", path, {"text": "撤回后迟到", "client_nonce": nonce}, expected=409)
        self.assertEqual(dropped["code"], "message_send_cancelled")
        self.assertEqual(len(self.call("GET", f"/api/threads/{thread}")["thread"]["threadMessages"]), 1)
        sent_nonce = "accepted-thread-nonce"
        self.call("POST", path, {"text": "已发送", "client_nonce": sent_nonce})
        too_late = self.call("POST", f"{path}/{sent_nonce}/cancel-send", {}, expected=409)
        self.assertEqual(too_late["code"], "message_already_sent")

    def test_existing_workspace_history_is_restored_once(self):
        database = self.root / "existing.sqlite"
        previous = test_seed()
        previous["messages"][1]["reactions"] = [{"emoji": "👍", "count": 1, "reacted": True}]
        with closing(sqlite3.connect(database)) as db, db:
            db.execute("CREATE TABLE workspace (id INTEGER PRIMARY KEY, payload TEXT NOT NULL)")
            db.execute("INSERT INTO workspace VALUES (1, ?)", (json.dumps(previous),))
        first = Workspace(database, self.models).receive(0, 100)
        second = Workspace(database, self.models).receive(0, 100)
        self.assertEqual(first, second)
        self.assertEqual([{key: value for key, value in entry.items() if key != "sequence"} for entry in first["messages"]],
                         previous["messages"])

    def test_model_configuration_crud_and_connection_test(self):
        listed = self.call("GET", "/api/models")["models"]
        self.assertEqual([item["id"] for item in listed], ["demo-planner", "demo-reviewer", "live-model"])
        self.assertNotIn("api_key", listed[-1])

        created = self.call("POST", "/api/models", {
            "name": "Configured model",
            "base_url": self.provider + "/v1",
            "model": "configured-model",
            "api_key": "local-secret",
        })["model"]
        model_id = created["id"]
        self.assertTrue(created["has_api_key"])
        self.assertNotIn("local-secret", str(self.call("GET", "/api/models")))

        discovered = self.call("POST", "/api/models/discover", {
            "id": model_id,
            "base_url": self.provider + "/v1",
            "api_key": "",
            "api_key_env": "",
        })["models"]
        self.assertEqual([item["id"] for item in discovered], ["configured-model", "second-model"])
        self.assertEqual(self.received[-1][0], "/v1/models")

        tested = self.call("POST", f"/api/models/{model_id}/test", {})
        self.assertEqual(tested["ok"], True)
        self.assertEqual(self.received[-1][0], "/v1/chat/completions")
        self.assertEqual(self.received[-1][1]["model"], "configured-model")

        updated = self.call("PATCH", f"/api/models/{model_id}", {
            "name": "Renamed model",
            "base_url": self.provider + "/v1",
            "model": "configured-model-2",
        })["model"]
        self.assertEqual(updated["name"], "Renamed model")
        self.assertTrue(updated["has_api_key"])

        bot = self.call("POST", "/api/bots", {"name": "Configured Bot", "model_id": model_id})
        self.call("DELETE", f"/api/models/{model_id}", expected=409)
        self.call("DELETE", f"/api/bots/{bot['id']}")
        self.call("DELETE", f"/api/models/{model_id}")
        self.assertEqual([item["id"] for item in self.call("GET", "/api/models")["models"]].count(model_id), 0)

        for bad_url in ("http://example.com/v1", "https://user:pass@example.com/v1", "ftp://example.com/v1"):
            with self.subTest(bad_url=bad_url):
                self.call("POST", "/api/models", {
                    "name": "Bad", "base_url": bad_url, "model": "m", "api_key": "x"
                }, expected=400)

    def test_lan_http_model_addresses_can_be_saved_and_reloaded(self):
        for base_url in ("http://10.0.0.3:8000/v1", "http://172.31.0.9/v1", "http://192.168.0.9:11434/v1",
                         "http://[fd00::5]:8000/v1", "http://[::ffff:192.168.0.9]/v1", "http://127.0.0.2/v1"):
            with self.subTest(base_url=base_url):
                self.assertEqual(validate_endpoint(base_url), base_url)
        for base_url in ("http://172.32.0.1/v1", "http://169.254.169.254/v1", "http://1.1.1.1/v1",
                         "http://[2001:4860::1]/v1", "http://secret@192.168.0.9/v1"):
            with self.subTest(base_url=base_url), self.assertRaises(ValueError):
                validate_endpoint(base_url)

        model = self.call("POST", "/api/models", {
            "name": "LAN model", "base_url": "http://192.168.0.9:11434/v1", "model": "test-model",
        })["model"]
        saved = Models(self.models.config_path).get_public(model["id"])
        self.assertEqual(saved["base_url"], "http://192.168.0.9:11434/v1")
        self.assertEqual(saved["model"], "test-model")

    def test_module_grants_are_separate_persistent_and_enforced(self):
        self.call("PATCH", "/api/bots/planner", {"model_id": "live-model"})
        self.call("POST", "/api/bots/planner/direct", {})
        denied = self.call("POST", "/api/threads", {"bot_id": "planner", "text": "规划一次发布"}, expected=403)
        self.assertEqual(denied["code"], "module_approval_required")
        self.assertEqual(denied["module"], "threads")
        granted = self.call("POST", "/api/module-grants/threads", {"approved": True})
        self.assertTrue(granted["grant"]["granted"])
        status = self.call("GET", "/api/module-grants")
        self.assertTrue(status["grants"]["threads"]["granted"])
        self.assertFalse(status["grants"]["workflows"]["granted"])
        workflow = self.call("POST", "/api/workflows", {"title": "未授权", "graph": {"nodes": [], "edges": [], "strokes": []}}, expected=403)
        self.assertEqual(workflow["module"], "workflows")
        thread = self.call("POST", "/api/threads", {"bot_id": "planner", "text": "规划一次发布"})
        self.assertIn("taskId", thread)
        for _ in range(40):
            current = self.call("GET", f"/api/threads/{thread['taskId']}")["thread"]
            if current["status"] != "working":
                break
            __import__("time").sleep(0.05)
        self.assertEqual(current["status"], "completed")
        self.assertEqual(current["threadMessages"][-1]["text"], "model response")
        reopened = Workspace(self.database, self.models, seed_data=self.seed_data)
        self.assertTrue(reopened.module_grant_status()["grants"]["threads"]["granted"])
        self.assertFalse(reopened.module_grant_status()["grants"]["workflows"]["granted"])

    def test_agent_tool_cannot_bypass_module_grant(self):
        denied = self.call("POST", "/api/workflows", {"title": "blocked", "graph": {}}, expected=403)
        self.assertEqual(denied["code"], "module_approval_required")
        self.call("POST", "/api/module-grants/workflows", {"approved": True})
        allowed = self.call("POST", "/api/workflows", {"title": "allowed", "graph": {"nodes": [], "edges": [], "strokes": []}})
        self.assertEqual(allowed["workflow"]["title"], "allowed")
        tool = self.call("POST", "/api/bots/planner/agent-tools", {
            "tool": "workflows_create",
            "arguments": {"title": "agent-made", "graph": {"nodes": [], "edges": [], "strokes": []}},
        })
        self.assertEqual(tool["result"]["workflow"]["title"], "agent-made")


    def test_group_bot_reads_old_voting_only_on_request(self):
        participants = [
            {"id": "planner", "name": "方案助手", "model_id": "live-model"},
            {"id": "reviewer", "name": "复核助手", "model_id": "live-model"},
            {"id": "voter-c", "name": "模型 C", "model_id": "live-model"},
            {"id": "voter-d", "name": "模型 D", "model_id": "live-model"},
        ]
        session = VotingSession.create("welcome", "沙盒方案", participants, 120, 100)
        session.d.update(status="complete", phase="complete", mode="collect", deadline=None)
        session.d["items"] = {
            "item-1": {"id": "item-1", "author_id": "planner", "text": "采用可恢复的审计快照", "slot": 1,
                       "state": "locked", "locked_round": 1},
        }
        session.d["rounds"] = {
            "1": {"counts": {"item-1": {"self": True, "external": 3, "total": 4, "consensus": True}},
                  "ballots": {"planner": {"self_vote": "item-1", "external_votes": []}}},
            "2": {"counts": {}, "ballots": {}},
        }
        session.d["challenges"] = [{"id": "challenge-1", "author_id": "reviewer", "item_id": "item-1",
                                    "point": "失败回退如何验证", "basis": "需要恢复路径"}]
        session.d["result"] = {"consensus": ["item-1"], "common_priority": [], "fallback": [],
                               "items": [], "fallback_ranking": [], "random_seed": "0" * 16}
        with self.workspace.transaction(write=True) as db:
            db.execute("INSERT INTO voting_sessions VALUES (?, ?, ?, ?)",
                       (session.d["id"], "welcome", "complete", json.dumps(session.d, ensure_ascii=False)))

        captured = {}
        def capture_model(bot, history, tools, execute, instructions_extra="", should_stop=None):
            archived = execute("group_chapter_search", {"query": "沙盒方案"})["chapters"]
            self.assertEqual(archived[0]["kind"], "vote")
            vote = execute("group_chapter_read", {"chapter_id": archived[0]["id"]})["vote"]
            captured.update(bot=bot["id"], history=history, extra=instructions_extra, vote=vote)
            return "已知悉投票结果"

        self.models.respond_with_tools = capture_model
        sent = self.send("welcome", "结合刚才的投票结果继续讨论", invoke_bots=True, bot_ids=["planner"])
        self.assertEqual(sent["replies"][0]["text"], "已知悉投票结果")
        self.assertEqual(captured["bot"], "planner")
        for previous in ("[投票记录同步]", "沙盒方案", "采用可恢复的审计快照", "失败回退如何验证"):
            self.assertNotIn(previous, captured["extra"])
            self.assertNotIn(previous, Models.chat_messages(captured["history"])[-1]["content"])
        self.assertIn("采用可恢复的审计快照", str(captured["vote"]))
        own_messages = [row["content"] for row in captured["history"] if row["role"] == "assistant"]
        self.assertTrue(any("可以先在群里确认报表" in content for content in own_messages))

    def test_bot_memory_clear_keeps_shared_history_available_on_request(self):
        self.call("PATCH", "/api/bots/planner", {"model_id": "live-model"})
        direct = self.call("POST", "/api/bots/planner/direct", {})
        private = self.send(direct["id"], "私聊旧消息", invoke_bots=True)["message"]
        with self.workspace.transaction(write=True) as db:
            db.execute("INSERT INTO memory_notes VALUES (?,?,?,?,?)",
                       ("planner", "BOT.md", "旧的私人记忆", "[]", 0))
            chapter = group_chapters.seal(db, "welcome")
        self.call("POST", "/api/module-grants/threads", {"approved": True})
        thread = self.call("POST", "/api/threads", {"bot_id": "planner", "text": "旧 Thread"})
        for _ in range(40):
            current = self.call("GET", f"/api/threads/{thread['taskId']}")["thread"]
            if current["status"] != "working": break
            __import__("time").sleep(0.05)
        unconfirmed = self.call("POST", "/api/bots/planner/memory/clear", {}, expected=409)
        self.assertIn("二次确认", unconfirmed["error"])
        cleared = self.call("POST", "/api/bots/planner/memory/clear", {"confirmed": True})
        self.assertGreaterEqual(cleared["deletedMessages"], 2)
        self.assertEqual(cleared["threadIds"], [])
        self.assertEqual(self.call("GET", f"/api/threads/{thread['taskId']}")["thread"]["id"], thread["taskId"])
        direct_messages = self.call("GET", f"/api/conversations/{direct['id']}/messages")["messages"]
        self.assertEqual(direct_messages, [])
        group_messages = self.call("GET", "/api/conversations/welcome/messages")["messages"]
        self.assertTrue(any(message["text"] == "如果工作 PC 暂时离线，这次报表怎么处理？" for message in group_messages))
        self.send("welcome", "清除后的新问题", invoke_bots=True, bot_ids=["planner"])
        model_messages = self.received[-1][1]["messages"]
        self.assertFalse(any("如果工作 PC 暂时离线" in str(message.get("content")) for message in model_messages))
        self.assertTrue(any("清除后的新问题" in str(message.get("content")) for message in model_messages))
        old = next(message for message in group_messages if "工作 PC 暂时离线" in message["text"])
        with self.workspace.transaction() as db:
            cutoff = self.workspace.read_workspace(db)["botMemoryCursors"]["planner"]
            self.assertIsNone(db.execute("SELECT 1 FROM memory_notes WHERE owner='planner'").fetchone())

        def capture(bot, history, tools, execute, instructions_extra="", should_stop=None):
            result = execute("group_chapter_search", {
                "query": "报表", "start_sequence": 1, "end_sequence": cutoff})
            self.assertIn(f"message:{old['id']}", [item["id"] for item in result["chapters"]])
            self.assertIn("共享群聊记录", instructions_extra)
            archive = execute("group_chapter_read", {"chapter_id": chapter["id"]})
            self.assertIn(old["id"], [message["id"] for message in archive["messages"]])
            message = execute("group_chapter_read", {"chapter_id": "message:" + old["id"]})
            self.assertEqual(message["text"], old["text"])
            round_info = execute("group_chapter_read", {"chapter_id": "round:" + old["id"]})
            self.assertTrue(round_info["replies"])
            with self.assertRaises(ApiError):
                execute("group_chapter_read", {"chapter_id": "message:" + private["id"]})
            return "已找到群聊原文"

        self.models.respond_with_tools = capture
        self.send("welcome", "查一下早期报表记录", invoke_bots=True, bot_ids=["planner"])

    def test_direct_response_in_flight_cannot_repopulate_privately_cleared_history(self):
        self.workspace.update_bot("planner", {"model_id": "live-model"})
        direct = self.call("POST", "/api/bots/planner/direct", {})
        entered, release = Event(), Event()

        def delayed(*args, **kwargs):
            entered.set()
            self.assertTrue(release.wait(8))
            return "清除前那条私聊的迟到回复"

        self.models.respond_with_tools = delayed
        with ThreadPoolExecutor(max_workers=1) as pool:
            pending = pool.submit(self.send, direct["id"], "待清除的私聊", invoke_bots=True)
            try:
                self.assertTrue(entered.wait(5))
                self.call("POST", "/api/bots/planner/memory/clear", {"confirmed": True})
            finally:
                release.set()
            self.assertEqual(pending.result(timeout=8)["replies"], [])
        self.assertEqual(self.call("GET", f"/api/conversations/{direct['id']}/messages")["messages"], [])


    def test_workflow_http_versions_and_run_cursor(self):
        self.call("POST", "/api/module-grants/workflows", {"approved": True})
        canvas = {"nodes": [{"id": "gate", "kind": "approval"}], "edges": []}
        key = self.call("POST", "/api/workflows", {"graph": canvas})["workflow"]["id"]
        url = f"/api/workflows/{key}"
        self.call("PATCH", url, {"baseRevision": 1, "graph": {"nodes": [], "edges": []}})
        version, = self.call("GET", url + "/versions")["versions"]
        entry = url + "/versions/" + version["id"]
        self.assertEqual(self.call("GET", entry)["graph"], canvas)
        self.call("POST", entry + "/restore", {}, expected=400)
        self.assertTrue(self.call("POST", entry + "/restore", {"baseRevision": 1})["conflict"])
        self.assertEqual(self.call("POST", entry + "/restore", {"baseRevision": 2})["revision"], 3)
        for _ in range(2):
            self.call("POST", url + "/runs", {})
        first = self.call("GET", url + "/runs?limit=1")
        row, = first["runs"]
        self.assertTrue(first["hasMore"])
        self.assertEqual(row["number"], 2)
        cursor = f"beforeStartedAt={row['startedAt']}&beforeId={row['id']}"
        last = self.call("GET", url + "/runs?limit=1&" + cursor)
        self.assertEqual([r["number"] for r in last["runs"]], [1])
        self.assertFalse(last["hasMore"])
        for invalid in ["limit=1&limit=1", "limit=200", "limit=zero", "beforeId=1", "beforeStartedAt=2"]:
            self.call("GET", url + "/runs?" + invalid, expected=400)

    def test_workflow_http_retry_dispatches_to_provider_once_and_syncs_result(self):
        self.call("POST", "/api/module-grants/workflows", {"approved": True})
        bot = self.call("POST", "/api/bots", {"name": "测试执行器"})
        canvas = {"nodes": [
            {"id": "prompt", "kind": "prompt", "fields": {"text": "original input"}},
            {"id": "gate", "kind": "condition", "fields": {"op": "equals", "value": "original input"}},
            {"id": "worker", "kind": "agent", "fields": {"botId": bot["id"]}},
            {"id": "wrong", "kind": "approval"},
            {"id": "result", "kind": "output"},
        ], "edges": [
            {"from": "prompt", "to": "gate"}, {"from": "gate", "to": "worker", "branch": "yes"},
            {"from": "gate", "to": "wrong", "branch": "no"}, {"from": "worker", "to": "result"},
        ]}
        workflow = self.call("POST", "/api/workflows", {"graph": canvas})["workflow"]
        url = f"/api/workflows/{workflow['id']}/runs"
        with ThreadPoolExecutor(4) as pool:
            starts = list(pool.map(lambda _: self.call("POST", url, {"requestId": "repeat"})["run"], range(4)))
        self.assertEqual(len({s["id"] for s in starts}), 1)
        run_id = starts[0]["id"]

        def settled():
            for _ in range(100):
                run = self.call("GET", f"/api/workflow-runs/{run_id}")["run"]
                if run["status"] != "running":
                    return run
                time.sleep(0.03)
            self.fail("工作流未结束")

        failed = settled()
        self.assertEqual(failed["status"], "failed")
        self.assertEqual(failed["steps"][-1]["nodeId"], "worker")
        self.call("PATCH", f"/api/bots/{bot['id']}", {"model_id": "live-model"})
        initial = self.call("GET", "/api/state?view=sync")
        retry = f"/api/workflow-steps/{failed['steps'][-1]['id']}/retry"
        self.assertEqual(self.call("POST", retry, {})["step"]["attempt"], 2)
        self.call("POST", retry, {}, expected=409)
        final = settled()
        self.assertEqual(final["status"], "done")
        self.assertEqual(final["steps"][-1]["input"], "model response")
        self.assertEqual(self.call("POST", url, {"requestId": "repeat"})["run"], final)
        self.assertEqual(len(self.call("GET", url)["runs"]), 1)
        self.assertEqual(len(self.received), 1)
        self.assertEqual(self.received[0][1]["messages"][-1]["content"], "original input")
        sync = self.call("GET", f"/api/sync?after={initial['message_revision']}&state_version={initial['state_version']}")
        self.assertEqual(sync["state"]["workflowActivity"][workflow["id"]],
                         {"runId": run_id, "stepId": final["steps"][-1]["id"], "status": "done"})
        self.assertNotIn("original input", json.dumps(sync))

    def test_workflow_agent_node_runs_with_real_model_chain(self):
        self.call("POST", "/api/module-grants/workflows", {"approved": True})
        graph = {"nodes": [
            {"id": "start", "kind": "trigger", "at": {"x": 0, "y": 0}, "fields": {"trigger": "manual"}},
            {"id": "agent", "kind": "agent", "at": {"x": 0, "y": 100}, "fields": {"botId": "planner", "task": "给出一个计划"}},
        ], "edges": [], "strokes": []}
        workflow = self.call("POST", "/api/workflows", {"title": "Agent 实跑", "graph": graph})["workflow"]
        started = self.call("POST", f"/api/workflows/{workflow['id']}/runs", {"requestId": "workflow-test-request"})["run"]
        self.assertEqual(started["status"], "running")
        for _ in range(60):
            run = self.call("GET", f"/api/workflow-runs/{started['id']}")["run"]
            if run["status"] not in ("running", "approval"):
                break
            __import__("time").sleep(0.05)
        self.assertEqual(run["status"], "done")
        agent_step = next(step for step in run["steps"] if step["kind"] == "agent")
        self.assertEqual(agent_step["status"], "done")
        self.assertIn("针对", agent_step["output"])
        self.assertNotEqual(agent_step["output"], "Bot 执行 已完成模拟执行。")


    def test_group_bots_decide_whether_to_join_and_do_not_force_reply_links(self):
        called = []
        def deciding_model(bot, history, tools, execute, instructions_extra="", should_stop=None):
            called.append(bot["id"])
            if bot["id"] == "planner":
                self.assertIn("[NO_REPLY]", instructions_extra)
                return "[NO_REPLY]"
            return "我来回答"
        self.models.respond_with_tools = deciding_model
        result = self.send("welcome", "群聊自主判断", invoke_bots=True)
        self.assertEqual(set(called), {"planner", "reviewer"})
        self.assertEqual(len(result["replies"]), 1)
        reply = result["replies"][0]
        self.assertEqual(reply["bot_id"], "reviewer")
        self.assertEqual(reply["text"], "我来回答")
        self.assertEqual(reply["reply_to"], result["message"]["id"])
        self.assertFalse(reply["reply_visible"])
        called.clear()
        selected = self.send("welcome", "只问复核", invoke_bots=True, bot_ids=["reviewer"])
        self.assertEqual(called, ["reviewer"])
        self.assertEqual([item["bot_id"] for item in selected["replies"]], ["reviewer"])


    def test_group_bots_run_concurrently_and_are_all_marked_thinking(self):
        entered = Event()
        release = Event()
        counter_lock = Lock()
        entered_count = 0

        def activity_model(bot, history, tools, execute, instructions_extra="", should_stop=None):
            nonlocal entered_count
            with counter_lock:
                entered_count += 1
                if entered_count == 2:
                    entered.set()
            self.assertTrue(release.wait(3))
            return bot["name"] + " 已回复"

        self.models.respond_with_tools = activity_model
        with ThreadPoolExecutor(max_workers=1) as clients:
            sending = clients.submit(self.send, "welcome", "并行处理", invoke_bots=True)
            self.assertTrue(entered.wait(2))
            activity = self.call("GET", "/api/state")["botActivity"]
            self.assertEqual(activity["planner"]["state"], "thinking")
            self.assertEqual(activity["reviewer"]["state"], "thinking")
            release.set()
            sent = sending.result(timeout=3)
        self.assertEqual([reply["bot_id"] for reply in sent["replies"]], ["planner", "reviewer"])
        self.assertEqual(self.call("GET", "/api/state")["botActivity"], {})

    def test_stop_disconnects_upstream_and_unblocks_next_message(self):
        self.call("PATCH", "/api/bots/planner", {"model_id": "live-model"})
        options = {"invoke_bots": True, "bot_ids": ["planner"]}
        for stage in ("headers", "body", "after_tool", "plain_fallback"):
            with self.subTest(stage=stage), ThreadPoolExecutor(max_workers=1) as clients:
                entered, disconnected = Event(), Event()

                def hang(handler):
                    if stage == "body":
                        handler.send_response(200)
                        handler.send_header("Content-Length", "9999")
                        handler.end_headers()
                        handler.wfile.write(b'{"choices":[')
                    handler.connection.settimeout(4)
                    entered.set()
                    try:
                        if not handler.connection.recv(1):
                            disconnected.set()
                    except ConnectionResetError:
                        disconnected.set()
                    except TimeoutError:
                        pass

                def unsupported(handler):
                    handler.send_response(400)
                    handler.end_headers()
                    handler.wfile.write(b"tools unsupported")

                if stage == "after_tool":
                    self.provider_messages.append({"tool_calls": [{"id": "m", "type": "function",
                        "function": {"name": "models_list", "arguments": "{}"}}]})
                if stage == "plain_fallback":
                    self.provider_messages.append(unsupported)
                self.provider_messages.extend([hang, {"content": "next " + stage}])
                sending = clients.submit(self.send, "welcome", "stop " + stage, **options)
                self.assertTrue(entered.wait(2))
                if stage == "after_tool":
                    self.assertEqual(self.received[-1][1]["messages"][-1]["role"], "tool")
                if stage == "plain_fallback":
                    self.assertNotIn("tools", self.received[-1][1])
                self.assertEqual(self.call("POST", "/api/conversations/welcome/stop", {})["stopped"], ["planner"])
                self.assertTrue(disconnected.wait(1), "upstream still connected")
                first = sending.result(timeout=1)
                self.assertEqual(first["replies"], [])
                # Assert release directly. A fresh request also pays for unrelated SQLite commits.
                self.assertFalse(self.workspace.conversation_locks["welcome"].locked())
                next_send = self.send("welcome", "next", **options)
                self.assertEqual(next_send["replies"][0]["text"], "next " + stage)
                self.assertFalse(any(row.get("reply_to") == first["message"]["id"]
                                     for row in self.workspace.snapshot()["messages"]))
                self.assertFalse(self.workspace.chat_turns)

    def test_stop_discards_late_tool_and_keeps_the_next_turn_alive(self):
        entered, release, finished = Event(), Event(), Event()
        self.call("POST", "/api/module-grants/workflows", {"approved": True})

        def delayed(bot, history, tools, execute, instructions_extra="", should_stop=None):
            if history[-1]["content"] == "first":
                entered.set()
                release.wait(4)
                try:
                    execute("workflows_create", {"title": "late"})
                finally:
                    finished.set()
            return "ok"

        self.models.respond_with_tools = delayed
        with ThreadPoolExecutor(max_workers=2) as clients:
            first = clients.submit(self.send, "welcome", "first", invoke_bots=True, discussion=True)
            try:
                self.assertTrue(entered.wait(2))
                self.assertCountEqual(self.call("POST", "/api/conversations/welcome/stop", {})["stopped"],
                                      ["planner", "reviewer"])
                self.assertEqual(first.result(timeout=1)["replies"], [])
                self.assertEqual(len(self.send("welcome", "second", invoke_bots=True)["replies"]), 2)
            finally:
                release.set()
            self.assertTrue(finished.wait(1))
            self.assertEqual(self.workspace.list_workflows()["workflows"], [])
            self.assertFalse(self.workspace.chat_turns)

    def test_stop_direct_does_not_cancel_same_bot_in_group(self):
        direct = self.workspace.direct("planner")["id"]
        group_started, waiting, release = Event(), Event(), Event()
        original = self.workspace.request_module_grant

        def requested(*args):
            result = original(*args)
            waiting.set()
            return result

        def respond(bot, history, tools, execute, **kwargs):
            if history[-1]["content"] == "group":
                group_started.set()
                release.wait(8)
                return "group response"
            execute("workflows_create", {"title": "cancelled"})
            return "unexpected"

        self.workspace.request_module_grant = requested
        self.models.respond_with_tools = respond
        with ThreadPoolExecutor(max_workers=2) as clients:
            group = clients.submit(self.workspace.send, "welcome", {
                "text": "group", "invoke_bots": True, "bot_ids": ["planner"]})
            try:
                self.assertTrue(group_started.wait(3))
                chat = clients.submit(self.workspace.send, direct, {"text": "direct"})
                self.assertTrue(waiting.wait(3))
                self.assertEqual(self.workspace.stop_conversation(direct)["stopped"], ["planner"])
                self.assertEqual(chat.result(timeout=1)["replies"], [])
                self.assertFalse(group.done())
            finally:
                release.set()
                self.workspace.grant_module("workflows", {"approved": True})
            self.assertEqual(group.result(timeout=3)["replies"][0]["text"], "group response")
            self.assertFalse(self.workspace.list_workflows()["workflows"])

    def test_workflow_management_opt_in_exposes_a_working_creation_tool(self):
        path = "/api/bots/reviewer"
        self.call("PATCH", path, {"model_id": "live-model"})
        options = {"invoke_bots": True, "bot_ids": ["reviewer"]}
        self.send("welcome", "创建 workflow", **options)
        before = self.received[-1][1]
        self.assertNotIn("workflows_create", {x["function"]["name"] for x in before["tools"]})
        self.assertIn("工作流管理", before["messages"][0]["content"])
        denied = self.call("PATCH", path, {"workflows_enabled": True}, expected=403)
        self.assertEqual(denied["module"], "workflows")
        self.call("POST", "/api/module-grants/workflows", {"approved": True})
        self.call("PATCH", path, {"workflows_enabled": "yes"}, expected=400)
        enabled = self.call("PATCH", path, {"workflows_enabled": True})
        self.assertIn("workflows.manage", enabled["capabilities"])
        self.provider_messages.append({"tool_calls": [{"id": "w", "type": "function", "function": {
            "name": "workflows_create", "arguments": json.dumps({"title": "test canvas"})}}]})
        self.send("welcome", "创建 workflow", **options)
        request = self.received[-2][1]
        self.assertIn("workflows_create", {x["function"]["name"] for x in request["tools"]})
        receipt = json.loads(self.received[-1][1]["messages"][-1]["content"])
        created = self.call("GET", "/api/workflows")["workflows"][0]
        self.assertEqual(created, receipt["result"]["workflow"])
        self.assertEqual(created["creatorBotId"], "reviewer")
        self.assertEqual(created["graph"], {"nodes": [], "edges": [], "strokes": []})
        self.assertIsNone(created["running"])
        disabled = self.call("PATCH", path, {"workflows_enabled": False})
        self.assertEqual(set(disabled["capabilities"]), set(enabled["capabilities"]) - {"workflows.manage"})
        self.call("POST", path + "/agent-tools", {"tool": "workflows_create", "arguments": {"title": "bad"}}, expected=403)
        self.call("PATCH", path, {"manage_team": True})
        self.call("POST", path + "/agent-tools", {"tool": "bots_create", "arguments": {
            "name": "child", "workflows_enabled": True}}, expected=403)

    def test_group_can_interrupt_each_member_independently(self):
        entered = Event()
        release = Event()
        lock = Lock()
        entered_count = 0

        def interrupting_model(bot, history, tools, execute, instructions_extra="", should_stop=None):
            nonlocal entered_count
            with lock:
                entered_count += 1
                if entered_count == 2:
                    entered.set()
            self.assertTrue(release.wait(4))
            if should_stop():
                return None
            return bot["name"] + " 已回复"

        self.models.respond_with_tools = interrupting_model
        with ThreadPoolExecutor(max_workers=1) as clients:
            sending = clients.submit(self.send, "welcome", "分别中断", invoke_bots=True)
            self.assertTrue(entered.wait(2))
            stopped = self.call("POST", "/api/conversations/welcome/stop", {"bot_id": "reviewer"})
            self.assertEqual(stopped["stopped"], ["reviewer"])
            activity = self.call("GET", "/api/state")["botActivity"]
            self.assertNotIn("reviewer", activity)
            self.assertIn("planner", activity)
            release.set()
            sent = sending.result(timeout=4)
        self.assertEqual([reply["bot_id"] for reply in sent["replies"]], ["planner"])
        self.assertEqual(self.call("GET", "/api/state")["botActivity"], {})

    def test_sandbox_operator_api_and_chat_tool_share_the_same_queue(self):
        self.call("POST", "/api/sandbox/exec", {"command": "pwd"}, expected=404)
        tool = "/api/bots/planner/agent-tools"
        self.call("POST", tool, {"tool": "sandbox_exec", "arguments": {"command": "pwd"}}, expected=403)
        self.call("PATCH", "/api/bots/planner", {"model_id": "live-model"})
        made = self.call("POST", tool, {"tool": "sandbox_exec", "arguments": {
            "action": "create", "path": "note.md", "content": "原始记录"}})["result"]
        self.provider_messages.append({"content": "", "tool_calls": [{"id": "call-1", "type": "function",
            "function": {"name": "sandbox_exec", "arguments": json.dumps({
                "action": "overwrite", "path": "note.md", "revision": made["revision"], "content": "新记录"})}}]})
        result = self.send("welcome", "更新文件", invoke_bots=True, bot_ids=["planner"])
        self.assertIn("等待审批", result["replies"][0]["text"])
        self.assertEqual(len(self.received), 1)
        self.assertNotIn("新记录", str(result))
        entry = self.call("GET", "/api/sandbox")["pending"][0]
        self.assertEqual((entry["botId"], entry["modelId"]), ("planner", "live-model"))
        route = "/api/sandbox/requests/" + entry["id"]
        detail = self.call("GET", route)
        self.assertEqual((detail["before"], detail["after"]), ("原始记录", "新记录"))
        payload = {"digest": detail["digest"], "approved": True}
        self.call("POST", route + "/decision", {**payload, "bot_id": "reviewer"}, expected=400)
        self.assertEqual(self.call("POST", route + "/decision", payload)["status"], "executed")
        self.call("POST", route + "/decision", payload, expected=409)
        read = self.call("POST", tool, {"tool": "sandbox_exec", "arguments": {"action": "read", "path": "note.md"}})
        self.assertEqual(read["result"]["content"], "新记录")
        self.assertFalse(self.call("GET", "/api/sandbox")["pending"])

    def test_sandbox_http_review_continues_in_original_chat_and_sync(self):
        judge = self.models.create({"name": "审核", "model": "judge-model", "base_url": self.provider + "/v1"})
        self.call("PATCH", "/api/bots/planner", {"model_id": "live-model", "sandbox_reviewers": [judge["id"]]})
        operator = "/api/sandbox/files/planner"
        self.call("POST", operator, {"action": "list", "bot_id": "reviewer"}, expected=400)
        self.assertEqual(self.call("POST", operator, {"action": "list"}), {"files": []})
        self.assertEqual(self.received, [])
        self.provider_messages.extend([
            {"tool_calls": [{"id": "file-1", "type": "function", "function": {"name": "sandbox_exec",
                "arguments": json.dumps({"action": "create", "path": "plan.md", "content": "private-draft"})}}]},
            {"content": '{"verdict":"review","reason":"uncertain"}'},
            {"content": "核对已完成"},
        ])
        result = self.send("welcome", "记录计划", invoke_bots=True, bot_ids=["planner"])
        message = result["replies"][0]
        snapshot = self.workspace.snapshot(compact=True)
        self.assertNotIn("private-draft", str(snapshot))
        key = message["sandboxRequest"]
        route = "/api/sandbox/requests/" + key
        detail = self.call("GET", route)
        self.assertEqual(detail["source"]["kind"], "chat")
        self.assertEqual(detail["reviews"][0]["modelId"], judge["id"])
        self.assertNotIn("tools", self.received[1][1])
        self.assertNotIn("private-draft", str(self.received[1]))
        self.assertNotIn("记录计划", str(self.received[1]))
        self.call("POST", route + "/decision", {"digest": detail["digest"], "approved": True})
        for _ in range(80):
            sync = self.workspace.sync(snapshot["message_revision"], snapshot["state_version"])
            if any(item["text"] == "核对已完成" for item in sync["messages"]):
                break
            time.sleep(.025)
        self.assertEqual([item["text"] for item in sync["messages"]], ["方案助手 · 文件操作已执行", "核对已完成"])
        notice, final = sync["messages"]
        self.assertEqual(notice["id"], message["id"])
        self.assertNotIn("sandboxRequest", notice)
        self.assertEqual(final["reply_to"], result["message"]["id"])
        self.assertEqual([body["model"] for _, body in self.received], ["example-model", "judge-model", "example-model"])
        self.assertEqual(self.received[-1][1]["messages"][-1]["tool_call_id"], "file-1")
        self.assertEqual(self.call("POST", operator, {"action": "read", "path": "plan.md"})["content"], "private-draft")

    def test_bot_activity_reports_processing_and_responding_around_tools(self):
        tool_entered = Event()
        tool_release = Event()
        responding_entered = Event()
        response_release = Event()

        real_tool = self.workspace.execute_agent_tool

        def execute_tool(bot_id, payload, **kwargs):
            tool_entered.set()
            self.assertTrue(tool_release.wait(3))
            return real_tool(bot_id, payload, **kwargs)

        def tool_model(bot, history, tools, execute, instructions_extra="", should_stop=None):
            self.assertEqual(execute("sandbox_exec", {"action": "list"})["result"]["files"], [])
            responding_entered.set()
            self.assertTrue(response_release.wait(3))
            return "工具结果正常"

        self.workspace.execute_agent_tool = execute_tool
        self.models.respond_with_tools = tool_model
        with ThreadPoolExecutor(max_workers=1) as clients:
            sending = clients.submit(self.send, "welcome", "测试处理状态", invoke_bots=True, bot_ids=["planner"])
            self.assertTrue(tool_entered.wait(2))
            processing = self.call("GET", "/api/state")["botActivity"]["planner"]
            self.assertEqual(processing["state"], "processing")
            tool_release.set()
            self.assertTrue(responding_entered.wait(2))
            responding = self.call("GET", "/api/state")["botActivity"]["planner"]
            self.assertEqual(responding["state"], "responding")
            self.assertEqual(responding["startedAt"], processing["startedAt"])
            response_release.set()
            sent = sending.result(timeout=3)
        self.assertEqual(sent["replies"][0]["text"], "工具结果正常")

    def test_tool_rounds_have_no_fixed_limit(self):
        tool_rounds = 12
        responses = []
        for index in range(tool_rounds):
            responses.append({
                "tool_calls": [{
                    "id": f"call-{index}",
                    "function": {
                        "name": "sandbox_exec",
                        "arguments": json.dumps({"action": "search", "query": f"step-{index}"}),
                    },
                }],
                "content": "",
            })
        responses.append({"content": "全部完成"})
        self.models._complete = lambda provider, messages, timeout=None, tools=None: responses.pop(0)
        executed = []
        result = self.models.respond_with_tools(
            {"model_id": "live-model", "instructions": ""},
            [{"role": "user", "content": "执行多步任务"}],
            [{"type": "function", "function": {"name": "sandbox_exec", "parameters": {"type": "object"}}}],
            lambda name, arguments: executed.append(arguments["query"]) or {"matches": []},
        )
        self.assertEqual(result, "全部完成")
        self.assertEqual(len(executed), tool_rounds)
        self.assertEqual(executed[-1], f"step-{tool_rounds - 1}")

    def test_discussion_mode_replies_in_order_and_starts_each_members_timer_on_its_turn(self):
        planner_entered = Event()
        reviewer_entered = Event()
        release_planner = Event()
        release_reviewer = Event()
        calls = []

        def ordered_model(bot, history, tools, execute, instructions_extra="", should_stop=None):
            calls.append(bot["id"])
            if bot["id"] == "planner":
                planner_entered.set()
                self.assertTrue(release_planner.wait(3))
            else:
                reviewer_entered.set()
                self.assertTrue(release_reviewer.wait(3))
            return bot["name"] + " 已回复"

        self.models.respond_with_tools = ordered_model
        with ThreadPoolExecutor(max_workers=1) as clients:
            sending = clients.submit(self.send, "welcome", "开始讨论", invoke_bots=True, discussion=True)
            self.assertTrue(planner_entered.wait(2))
            self.assertFalse(reviewer_entered.wait(0.3))
            first = self.call("GET", "/api/state")["botActivity"]
            self.assertEqual(first["planner"]["state"], "thinking")
            self.assertIsInstance(first["planner"]["startedAt"], int)
            self.assertEqual(first["reviewer"]["state"], "queued")
            self.assertIsNone(first["reviewer"]["startedAt"])
            release_planner.set()
            self.assertTrue(reviewer_entered.wait(2))
            second = self.call("GET", "/api/state")["botActivity"]
            self.assertNotIn("planner", second)
            self.assertEqual(second["reviewer"]["state"], "thinking")
            self.assertGreaterEqual(second["reviewer"]["startedAt"], first["planner"]["startedAt"])
            release_reviewer.set()
            sent = sending.result(timeout=3)
        self.assertEqual(calls, ["planner", "reviewer"])
        self.assertEqual([reply["bot_id"] for reply in sent["replies"]], ["planner", "reviewer"])

    def test_model_connection_error_is_not_retried_as_plain_reply(self):
        calls = []

        def disconnected(provider, messages, timeout=None, tools=None):
            calls.append({"timeout": timeout, "tools": tools})
            raise ModelError("模型服务连接中断或未能完成回复")

        self.models._complete = disconnected
        with self.assertRaisesRegex(ModelError, "连接中断"):
            self.models.respond_with_tools(
                {"model_id": "live-model", "instructions": ""},
                [{"role": "user", "content": "执行长任务"}],
                [{"type": "function", "function": {"name": "sandbox_exec", "parameters": {"type": "object"}}}],
                lambda name, arguments: {"ok": True},
            )
        self.assertEqual(len(calls), 1)
        self.assertIsNone(calls[0]["timeout"])


    def test_attachment_upload_message_and_read_pipeline(self):
        direct = self.call("POST", "/api/bots/planner/direct", {})
        owner = "direct:planner"
        upload_id = "attachment-test-1"
        raw = "原版附件测试".encode("utf-8")
        uploaded = self.call("POST", f"/api/uploads/{upload_id}", {
            "botId": owner, "uploadId": upload_id, "name": "sample.txt",
            "offset": 0, "done": True, "data": base64.b64encode(raw).decode(),
        })
        self.assertTrue(uploaded["done"])
        self.assertEqual(uploaded["size"], len(raw))
        message = self.call("POST", f"/api/conversations/{direct['id']}/messages", {
            "text": "", "invoke_bots": False, "attachments": [upload_id],
            "message_id": "attachment-message-test",
        })["message"]
        self.assertEqual(message["attachments"], [{"id": upload_id, "name": "sample.txt", "size": len(raw)}])
        read = self.call("POST", f"/api/uploads/{upload_id}/read", {"botId": owner, "offset": 0})
        self.assertEqual(base64.b64decode(read["data"]), raw)
        self.assertEqual(read["size"], len(raw))
        denied = self.call("POST", f"/api/uploads/{upload_id}/read", {"botId": "group:elsewhere", "offset": 0}, expected=400)
        self.assertIn("不属于", denied["error"])


    def test_manager_bot_can_create_and_delegate_only_its_capabilities(self):
        self.call("PATCH", "/api/bots/planner", {"manage_team": True})
        created = self.call("POST", "/api/bots/planner/agent-tools", {
            "tool": "bots_create",
            "arguments": {"name": "Worker", "capabilities": ["sandbox.exec"], "instructions": "执行任务"},
        })["result"]["bot"]
        self.assertEqual(created["created_by"], "planner")
        self.assertEqual(created["capabilities"], ["sandbox.exec"])
        listed = self.call("POST", "/api/bots/planner/agent-tools", {"tool": "bots_list", "arguments": {}})["result"]["bots"]
        self.assertTrue(any(item["id"] == created["id"] for item in listed))
        granted = self.call("POST", "/api/bots/planner/agent-tools", {
            "tool": "capabilities_grant",
            "arguments": {"bot_id": created["id"], "capabilities": ["threads.manage"]},
        })["result"]["bot"]
        self.assertIn("threads.manage", granted["capabilities"])
        denied = self.call("POST", f"/api/bots/{created['id']}/agent-tools", {"tool": "bots_list", "arguments": {}}, expected=403)
        self.assertEqual(denied["code"], "capability_denied")
        manager = self.call("POST", "/api/bots/planner/agent-tools", {"tool": "capabilities_list", "arguments": {}})["result"]
        self.assertIn("sandbox.exec", manager["catalog"][0]["id"] + manager["catalog"][1]["id"] + manager["catalog"][2]["id"])
        self.call("POST", "/api/bots/planner/agent-tools", {
            "tool": "capabilities_revoke",
            "arguments": {"bot_id": created["id"], "capabilities": ["threads.manage"]},
        })
        with self.workspace.state() as (_, data):
            planner = next(bot for bot in data["bots"] if bot["id"] == "planner")
            worker = next(bot for bot in data["bots"] if bot["id"] == created["id"])
            manager_tools = {tool["function"]["name"] for tool in self.workspace.tools_for_bot(planner)}
            worker_tools = {tool["function"]["name"] for tool in self.workspace.tools_for_bot(worker)}
        self.assertIn("bots_create", manager_tools)
        self.assertIn("sandbox_exec", manager_tools)
        self.assertIn("sandbox_exec", worker_tools)
        self.assertNotIn("threads_create", worker_tools)
        self.assertNotIn("bots_create", worker_tools)


    def test_device_offline_approval_scope_and_fallback(self):
        def create(bot_id, action):
            return self.call("POST", "/api/tasks", {"conversation_id": "welcome", "bot_id": bot_id, "action": action})

        messages_before = self.call("GET", "/api/state")["messages"]
        waiting = create("planner", "inspect")
        self.assertEqual(waiting["status"], "waiting_device")
        sandbox = create("planner", "summarize")
        self.assertEqual((sandbox["status"], sandbox["device_id"]), ("pending_approval", "sandbox"))
        done = self.call("POST", f"/api/tasks/{sandbox['id']}/decision", {"approved": True})
        self.assertEqual(done["status"], "completed")
        self.call("PATCH", "/api/devices/pc-work", {"online": True})
        tasks = {item["id"]: item for item in self.call("GET", "/api/state")["tasks"]}
        self.assertEqual(tasks[waiting["id"]]["status"], "pending_approval")
        self.assertEqual(create("reviewer", "inspect")["status"], "completed")
        self.assertEqual(create("reviewer", "draft")["status"], "denied")
        self.call("PATCH", "/api/bots/planner", {"approval_mode": "full"})
        self.assertEqual(create("planner", "draft")["status"], "completed")
        self.assertEqual(self.call("GET", "/api/state")["messages"], messages_before)


if __name__ == "__main__":
    unittest.main()
