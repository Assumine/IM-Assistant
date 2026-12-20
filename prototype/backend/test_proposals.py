import json
import tempfile
import unittest
from pathlib import Path
from threading import Event, Lock
from time import monotonic, sleep, time
from urllib.request import Request, urlopen

from api_fields import ApiError
from models import Models, ModelTransientError
from proposal_store import issue_context, vote_context
from proposals import OWNER
from server import LocalServer
from state import Workspace
from test_prototype import running
from voting import FixedOptionBallot


class ProposalTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        self.models = Models(root / "models.json", include_demo_models=True)
        self.ws = Workspace(root / "workspace.db", self.models)
        self.store = self.ws.proposals
        self.addCleanup(self.store.close)
        self.model_id = self.models.public()[0]["id"]
        self.writer, self.reader, self.other = (self.ws.create_bot({"name": name, "model_id": self.model_id})["id"]
                                                 for name in ("主写", "评阅", "复核"))
        self.room = self.ws.create_group({"name": "案卷"})["id"]
        for bot in (self.writer, self.reader, self.other):
            self.ws.invite(self.room, {"bot_id": bot})
        self.config = {"title": "上线方案", "goal": "安全上线", "constraints": "保留回滚能力", "writer_id": self.writer,
                       "member_ids": [self.writer, self.reader, self.other], "include_owner": True, "draft_paragraphs": 2, "auto_advance": False}
        self.proposal_id = self.store.create(self.room, self.config)["proposal"]["id"]

    def get(self):
        return self.store.get(self.proposal_id)["proposal"]

    def act(self, action, actor=OWNER, **fields):
        return self.store.act(self.proposal_id, {"action": action, **fields}, actor, group_id=self.room,
                              model_id=self.model_id)["proposal"]

    def note(self, sentence, text, actor=None, **extra):
        result = self.act("annotate", actor or self.reader, sentence_ids=[sentence], kind="challenge",
                          text=text, basis="基于发布约束", **extra)
        return result["annotations"][-1]["issue_id"]

    def wait_state(self, predicate):
        until = monotonic() + 8
        while monotonic() < until:
            state = self.get()
            if predicate(state):
                return state
            sleep(.04)
        self.fail(f"状态未就绪：{state['phase']} {state['activity']}")

    def test_full_workflow_keeps_versions_and_votes_only_remaining_disagreement(self):
        one = self.act("paragraph", text="第八周上线。预备回滚。")["paragraphs"][0]["sentences"]
        two = self.act("paragraph", text="保留三份存档。")["paragraphs"][1]["sentences"]
        dis = self.note(two[0]["id"], "存档天数应为多少")
        agreed = self.note(one[0]["id"], "增加全量验收")
        self.act("finish_draft")
        self.act("advance")
        self.assertEqual(self.get()["active_issue_id"], agreed)
        with self.assertRaises(ApiError) as err:
            self.act("replace_draft", self.reader, sentence_id=one[0]["id"], version=1, text="越权")
        self.assertEqual(err.exception.status, 403)
        self.act("propose", issue_id=agreed, kind="replace", text="全量验收后，第八周上线。", basis="回应验收")
        for actor in (OWNER, self.writer, self.reader):
            self.act("stance", actor, issue_id=agreed, version=1, stance="agree")
        self.assertEqual(self.get()["paragraphs"][0]["sentences"][0]["version"], 1)
        self.act("stance", self.other, issue_id=agreed, version=1, stance="agree")
        self.assertEqual(self.get()["active_issue_id"], dis)
        second = self.note(one[0]["id"], "新增地区验收要求", issue_id=agreed, new_problem="前次未覆盖新地区")
        self.assertNotEqual(second, agreed)
        self.assertEqual(self.get()["active_issue_id"], dis)
        self.act("propose", issue_id=dis, kind="replace", text="存档七天。", basis="一般场景")
        self.act("stance", self.reader, issue_id=dis, version=1, stance="disagree")
        self.act("close_issue", issue_id=dis)
        self.act("advance")
        self.act("advance")
        self.assertEqual(self.get()["active_issue_id"], second)
        self.act("propose", issue_id=second, kind="keep", basis="已包含所有地区")
        for actor in (OWNER, self.writer, self.reader, self.other):
            self.act("stance", actor, issue_id=second, version=1, stance="agree")
        self.assertEqual(self.get()["active_issue_id"], dis)
        self.act("stance", self.reader, issue_id=dis, version=2, stance="disagree")
        self.act("close_issue", issue_id=dis)
        self.act("advance")
        started = self.act("open_vote", issue_id=dis, options=[
            {"label": "七天", "kind": "replace", "text": "存档七天。", "basis": "成本"},
            {"label": "三十天", "kind": "replace", "text": "存档三十天。", "basis": "审计"},
        ])
        vote = started["votes"][0]
        self.assertEqual(vote["threshold"], 3)
        selection = vote["options"][1]["id"]
        for actor in (OWNER, self.writer, self.reader):
            self.act("vote", actor, vote_id=vote["id"], option_id=selection)
        self.assertEqual(self.get()["votes"][0]["status"], "open")
        self.act("vote", self.other, vote_id=vote["id"], option_id=None)
        self.act("publish")
        state = self.get()
        self.assertEqual(state["phase"], "published")
        self.assertEqual(state["paragraphs"][1]["sentences"][0]["text"], "存档三十天。")
        writes = [row for row in state["history"] if row["action"] == "write_back"]
        self.assertEqual(writes[-1]["vote_id"], vote["id"])
        self.assertEqual(writes[-1]["before"][0]["text"], "保留三份存档。")
        self.assertEqual(writes[-1]["after"][0]["version"], 2)
        self.assertEqual(state["annotations"][0]["anchors"][0]["version"], 1)

    def test_changed_sentence_requires_new_confirmation_and_frozen_new_notes_wait(self):
        first = self.act("paragraph", text="保存原稿。")["paragraphs"][0]["sentences"][0]
        second = self.act("paragraph", text="额外操作。")["paragraphs"][1]["sentences"][0]
        initial = self.note(first["id"], "原方案说明")
        self.act("replace_draft", sentence_id=first["id"], version=1, text="更新原稿。")
        self.assertEqual(self.get()["annotations"][0]["status"], "stale")
        self.act("finish_draft")
        self.act("advance")
        self.act("propose", issue_id=initial, kind="keep", basis="原稿仍适用")
        self.act("stance", self.reader, issue_id=initial, version=1, stance="agree")
        self.act("propose", issue_id=initial, kind="replace", text="保留两个版本。", basis="追溯")
        with self.assertRaises(ApiError):
            self.act("stance", self.other, issue_id=initial, version=1, stance="agree")
        self.assertEqual(self.get()["issues"][0]["stances"], {})
        self.act("close_issue", issue_id=initial)
        self.act("advance")
        self.act("advance")
        self.note(second["id"], "复核冻结后出现的问题")
        self.assertEqual(self.get()["issues"][-1]["cycle"], "backlog")
        self.act("close_issue", issue_id=initial)
        self.act("advance")
        backlog = self.get()["issues"][-1]["id"]
        self.act("mark_blocking", issue_id=backlog, blocking=True)
        with self.assertRaises(ApiError):
            self.act("publish")
        self.act("mark_blocking", issue_id=backlog, blocking=False)
        self.act("publish")
        self.act("reopen", issue_id=backlog, reason="关键操作不可执行")
        self.assertEqual(self.get()["phase"], "review")
        self.assertEqual(self.get()["issues"][-1]["reopens"], backlog)

    def test_fixed_ballot_uses_frozen_roster_with_timeout_and_no_inherited_majority(self):
        options = [{"id": "a"}, {"id": "b"}]
        result = FixedOptionBallot.create("issue", options, ["w", "r", "o", OWNER], 200)
        FixedOptionBallot.cast(result, "w", "a", 100)
        FixedOptionBallot.cast(result, "r", "a", 110)
        FixedOptionBallot.cast(result, "o", None, 120)
        FixedOptionBallot.close(result)
        self.assertIsNone(result["winner_id"])
        self.assertEqual(result["threshold"], 3)
        self.assertFalse(FixedOptionBallot.cast(result, "w", "a", 300))

    def test_requested_models_debate_a_single_issue_and_vote_only_the_current_text(self):
        row = self.act("paragraph", text="发布后可以回滚。")["paragraphs"][0]["sentences"][0]
        issue_id = self.note(row["id"], "明确回滚触发条件")
        self.act("finish_draft")
        self.act("advance")

        def model(bot, prompt, timeout):
            _, value = prompt.split("\n", 1)
            context = json.loads(value)
            self.assertEqual(context["issue"]["id"], issue_id)
            if context["issue"]["proposal"]:
                return json.dumps({"action": "stance", "stance": "agree", "text": "条件明确"})
            if bot["id"] == self.writer:
                return json.dumps({"action": "propose", "kind": "replace", "text": "错误持续十分钟即回滚。", "basis": "可监测"})
            return json.dumps({"action": "discuss", "text": "建议明确持续时间"})

        self.models.proposal_action = model
        self.act("ask_bots")
        state = self.wait_state(lambda value: len(value["activity"]) == 3 and
                                all(job["state"] != "running" for job in value["activity"].values()))
        self.assertEqual(len(state["issues"][0]["messages"]), 2)
        version = state["issues"][0]["proposal"]["version"]
        self.act("ask_bots")
        state = self.wait_state(lambda value: len(value["issues"][0]["stances"]) == 3)
        self.assertEqual(state["paragraphs"][0]["sentences"][0]["text"], "发布后可以回滚。")
        self.act("stance", issue_id=issue_id, version=version, stance="agree")
        self.assertEqual(self.get()["paragraphs"][0]["sentences"][0]["text"], "错误持续十分钟即回滚。")

    def test_http_routes_and_model_paragraph_publishes_before_draft_finishes(self):
        started_last = Event()
        release_last = Event()
        self.addCleanup(release_last.set)

        def model(bot, raw, timeout):
            prompt, data = raw.split("\n", 1)
            details = json.loads(data)
            if "outline_position" in details:
                if details["outline_position"] == 2:
                    started_last.set()
                    release_last.wait(6)
                    return json.dumps({"text": "第二段整理发布。"})
                return json.dumps({"text": "第一段明确范围。"})
            self.assertTrue(details["anchors"])
            return json.dumps({"annotations": [{"sentence_ids": [details["anchors"][0]["id"]],
                                                "kind": "addition", "text": "补充例子", "basis": "便于验收"}]})

        self.models.proposal_action = model
        with running(LocalServer(0, self.ws, None)) as base:
            url = f"{base}/api/proposals/{self.proposal_id}"
            request = Request(url + "/actions", data=b'{"action":"start_drafting"}',
                              headers={"Content-Type": "application/json"})
            with urlopen(request, timeout=3) as response:
                self.assertEqual(json.load(response)["proposal"]["phase"], "draft")
            self.assertTrue(started_last.wait(5))
            intermediate = self.wait_state(lambda state: bool(state["annotations"]))
            self.assertEqual(len(intermediate["paragraphs"]), 1)
            self.assertEqual(intermediate["phase"], "draft")
            self.assertFalse(any(row["author_id"] == self.writer for row in intermediate["annotations"]))
            release_last.set()
            final = self.wait_state(lambda state: state["phase"] == "reading")
            self.assertEqual(len(final["paragraphs"]), 2)
            final = self.wait_state(lambda state: all(row["state"] != "running" for row in state["activity"].values()))
            with urlopen(f"{url}?after={final['revision']}", timeout=3) as response:
                self.assertEqual(json.load(response), {"unchanged": True})
            with urlopen(f"{base}/api/groups/{self.room}/proposal", timeout=3) as response:
                self.assertEqual(json.load(response)["proposal"]["id"], self.proposal_id)

    def test_deadlines_advance_frozen_queues_without_discarding_late_notes(self):
        row = self.act("paragraph", text="设定回滚条件。\n日志应保留。")["paragraphs"][0]["sentences"]
        issue = self.note(row[0]["id"], "缺少阈值")
        self.act("finish_draft")
        self.store.expire_one(self.proposal_id, time() + 121)
        state = self.get()
        self.assertEqual((state["phase"], state["active_issue_id"]), ("discussion", issue))
        self.store.expire_one(self.proposal_id, time() + 242)
        self.act("advance")
        self.store.expire_one(self.proposal_id, time() + 121)
        self.assertEqual(self.get()["phase"], "review")
        late = self.note(row[1]["id"], "复核清单冻结后才发现的风险")
        self.store.expire_one(self.proposal_id, time() + 242)
        state = self.get()
        self.assertEqual(state["active_issue_id"], None)
        backlog = next(item for item in state["issues"] if item["id"] == late)
        self.assertEqual((backlog["cycle"], backlog["status"]), ("backlog", "queued"))

    def test_admin_can_manage_without_a_vote_and_membership_cannot_change_mid_issue(self):
        self.act("set_members", member_ids=[self.writer, self.reader], include_owner=False)
        row = self.act("paragraph", text="每周检查运行情况。")["paragraphs"][0]["sentences"][0]
        issue = self.note(row["id"], "标记检查责任人")
        self.act("finish_draft")
        self.act("advance")
        self.act("propose", issue_id=issue, kind="keep", basis="由外部岗位表分配")
        with self.assertRaises(ApiError) as invalid_owner:
            self.act("stance", issue_id=issue, version=1, stance="agree")
        self.assertEqual(invalid_owner.exception.status, 403)
        with self.assertRaises(ApiError):
            self.act("set_members", member_ids=[self.writer, self.other], include_owner=True)
        with self.assertRaises(ApiError):
            self.act("stance", self.other, issue_id=issue, version=1, stance="agree")
        self.act("stance", self.writer, issue_id=issue, version=1, stance="agree")
        self.assertEqual(self.get()["active_issue_id"], issue)
        self.act("stance", self.reader, issue_id=issue, version=1, stance="agree")
        self.assertEqual(self.get()["issues"][0]["status"], "tentative")

    def test_transient_model_error_waits_and_auto_retries(self):
        self.switch_to_auto()
        self.act("paragraph", text="先备份。")
        self.act("finish_draft")
        calls = []

        def model(bot, raw, timeout):
            calls.append(bot["id"])
            if bot["id"] == self.reader and calls.count(self.reader) == 1:
                raise ModelTransientError("模型服务返回 HTTP 429", retry_after=0.08)
            return json.dumps({"annotations": []})

        self.models.proposal_action = model
        self.tick()
        waiting = self.wait_state(
            lambda state: any(job.get("retry_at") for job in state["activity"].values())
            and all(job["state"] == "complete" or job.get("retry_at") for job in state["activity"].values()))
        row = next(job for job in waiting["activity"].values() if job.get("retry_at"))
        self.assertEqual(row["state"], "running")
        self.assertEqual(row["attempts"], 1)
        self.assertIn("自动重试", row["reason"])
        self.assertFalse(any(job["state"] == "failed" for job in waiting["activity"].values()))
        sleep(0.1)
        for _ in range(30):
            self.tick()
            state = self.get()
            if all(job["state"] == "complete" for job in state["activity"].values()):
                break
            sleep(0.02)
        self.assertTrue(all(job["state"] == "complete" for job in state["activity"].values()))
        self.assertEqual(calls.count(self.reader), 2)
        self.assertFalse(any(job.get("retry_at") for job in state["activity"].values()))

    def test_auto_draft_reviews_are_serialized_per_actor(self):
        self.switch_to_auto()
        lock = Lock()
        active, peak, calls = {}, {}, []

        def model(bot, raw, timeout):
            details = json.loads(raw.split("\n", 1)[1])
            if "outline_position" in details:
                return json.dumps({"text": f"第{details['outline_position']}段正文。"})
            with lock:
                active[bot["id"]] = active.get(bot["id"], 0) + 1
                peak[bot["id"]] = max(peak.get(bot["id"], 0), active[bot["id"]])
                calls.append(bot["id"])
            sleep(0.08)
            with lock:
                active[bot["id"]] -= 1
            return json.dumps({"annotations": []})

        self.models.proposal_action = model
        state = self.get()
        for _ in range(300):
            self.tick()
            sleep(0.02)
            state = self.get()
            if (len(calls) == 4 and state["activity"].get("draft", {}).get("state") == "complete"
                    and all(job["state"] == "complete" for job in state["activity"].values())):
                break
        self.assertEqual(peak.get(self.reader), 1)
        self.assertEqual(peak.get(self.other), 1)
        self.assertEqual(len(calls), 4)
        self.assertEqual(len(state["paragraphs"]), 2)

    def test_phase_change_cleans_stale_retry_jobs(self):
        self.switch_to_auto()
        self.act("paragraph", text="先备份。")

        def model(bot, raw, timeout):
            if bot["id"] == self.reader:
                raise ModelTransientError("模型服务返回 HTTP 429", retry_after=60)
            return json.dumps({"annotations": []})

        self.models.proposal_action = model
        self.act("ask_bots")
        waiting = self.wait_state(
            lambda state: len(state["activity"]) == 2
            and any(job.get("retry_at") for job in state["activity"].values())
            and all(job["state"] == "complete" or job.get("retry_at") for job in state["activity"].values()))
        self.assertTrue(any(job.get("retry_at") for job in waiting["activity"].values()))
        after = self.act("finish_draft")
        self.assertEqual(after["phase"], "reading")
        self.assertTrue(all(job["state"] == "complete" for job in after["activity"].values()))
        self.assertTrue(any(job.get("superseded") for job in after["activity"].values()))
        self.assertFalse(any(job["state"] in {"failed", "interrupted"} or job.get("retry_at")
                             for job in after["activity"].values()))

    def switch_to_auto(self):
        with self.ws.transaction(write=True) as db:
            proposal = self.store.read(db, self.proposal_id)
            proposal.d["auto_advance"] = True
            self.store.save(db, proposal)

    def tick(self):
        self.store.tick_auto(self.proposal_id, time())

    def test_automatic_clause_rejection_sequential_discussion_and_fixed_ballot(self):
        self.switch_to_auto()
        self.act("set_members", member_ids=self.config["member_ids"], include_owner=False)
        row = self.act("paragraph", text="📦准备发布；观察十分钟。")["paragraphs"][0]["sentences"][0]
        span = {"sentence_id": row["id"], "start": 7, "end": 13, "version": 1,
                "text": "观察十分钟。", "replacement": "观察半小时。"}
        with self.assertRaises(ApiError):
            self.note(row["id"], "无效 UTF-16", span={**span, "start": 1}, suggestion="📦准备发布；观察半小时。")
        with self.assertRaises(ApiError):
            self.note(row["id"], "更改旁边分句", span=span, suggestion="跳过准备；观察半小时。")
        issue_id = self.note(row["id"], "延长观察窗口", span=span, suggestion="📦准备发布；观察半小时。")
        self.assertEqual(self.get()["annotations"][0]["span"], span)
        self.act("finish_draft")
        self.store.expire_one(self.proposal_id, time() + 121)
        with self.assertRaises(ApiError) as denied:
            self.act("discuss", self.other, issue_id=issue_id, text="无关成员")
        self.assertEqual(denied.exception.status, 403)
        with self.assertRaises(ApiError):
            self.act("propose", self.writer, issue_id=issue_id, kind="replace", text="跳过准备；观察半小时。", basis="测试")

        calls = []

        def model(bot, raw, timeout):
            _, data = raw.split("\n", 1)
            context = json.loads(data)
            calls.append(bot["id"])
            if "options" in context:
                return json.dumps({"option_id": context["options"][1]["id"]})
            if bot["id"] == self.reader:
                return json.dumps({"action": "discuss", "text": "建议观察半小时"})
            self.assertEqual(context["issue"]["messages"][-1]["author_id"], self.reader)
            return json.dumps({"action": "propose", "kind": "keep", "basis": "原设定已覆盖"})

        self.models.proposal_action = model
        self.tick()
        self.wait_state(lambda state: len(state["issues"][0]["messages"]) == 1)
        self.tick()
        state = self.wait_state(lambda state: state["issues"][0]["status"] == "disputed")
        self.assertTrue(state["issues"][0]["writer_rejected"])
        self.assertEqual(state["issues"][0]["stances"], {})
        self.assertEqual(calls, [self.reader, self.writer])
        self.tick()
        self.assertEqual(self.get()["phase"], "review_collect")
        self.store.expire_one(self.proposal_id, time() + 121)
        self.tick()
        self.tick()
        state = self.wait_state(lambda state: state["votes"] and state["votes"][0]["status"] == "decided")
        vote = state["votes"][0]
        self.assertEqual(vote["voters"], [self.writer, self.reader])
        self.assertEqual(vote["threshold"], 2)
        self.assertCountEqual(calls[2:], [self.writer, self.reader])
        self.assertEqual(state["paragraphs"][0]["sentences"][0]["text"], "📦准备发布；观察半小时。")
        self.assertEqual(state["phase"], "frozen")
        self.assertEqual(self.act("publish")["phase"], "published")

    def test_pause_freezes_discussion_jobs_and_resume_extends_deadline(self):
        self.switch_to_auto()
        row = self.act("paragraph", text="先测试，再发布。")["paragraphs"][0]["sentences"][0]
        issue_id = self.note(row["id"], "确认暂停行为")
        self.act("finish_draft")
        self.act("advance")
        started = Event()
        released = Event()
        self.addCleanup(released.set)
        calls = []

        def model(bot, raw, timeout):
            calls.append(bot["id"])
            started.set()
            released.wait(5)
            return json.dumps({"action": "discuss", "text": "迟到意见"})

        self.models.proposal_action = model
        self.tick()
        self.assertTrue(started.wait(3))
        paused = self.act("pause")
        self.assertTrue(paused["paused"])
        self.assertEqual(paused["active_issue_id"], issue_id)
        self.assertFalse(any(job["state"] == "running" for job in paused["activity"].values()))
        with self.assertRaises(ApiError) as blocked:
            self.act("advance")
        self.assertEqual(blocked.exception.status, 409)
        self.store.expire_one(self.proposal_id, time() + 10000)
        self.assertEqual(self.get()["phase"], "discussion")
        released.set()
        sleep(.15)
        with self.ws.transaction(write=True) as db:
            proposal = self.store.read(db, self.proposal_id)
            before = proposal.d["deadline"]
            proposal.d["paused_at"] = time() - 30
            self.store.save(db, proposal)
        resumed = self.act("resume")
        self.assertFalse(resumed["paused"])
        with self.ws.transaction() as db:
            after = self.store.read(db, self.proposal_id).d["deadline"]
        self.assertGreaterEqual(after, before + 29)
        calls_before = len(calls)
        self.tick()
        until = monotonic() + 3
        while len(calls) == calls_before and monotonic() < until:
            sleep(.02)
        self.assertGreater(len(calls), calls_before)

    def test_group_lists_multiple_proposals_and_creation_keeps_earlier_ones(self):
        second = self.store.create(self.room, {**self.config, "title": "第二份方案"})["proposal"]
        rows = self.store.list_for_group(self.room)["proposals"]
        self.assertEqual({row["id"] for row in rows}, {self.proposal_id, second["id"]})
        self.assertEqual([row["title"] for row in rows], ["第二份方案", "上线方案"])
        self.assertTrue(all(row["phase"] == "draft" for row in rows))
        self.assertEqual(self.store.for_group(self.room)["proposal"]["id"], second["id"])

    def test_new_auto_proposal_starts_draft_and_retries_after_failure(self):
        room = self.ws.create_group({"name": "自动起草"})["id"]
        self.ws.invite(room, {"bot_id": self.writer})
        self.room = room
        config = {**self.config, "member_ids": [self.writer], "draft_paragraphs": 2}
        del config["auto_advance"]
        proposal = self.store.create(room, config)["proposal"]
        self.assertTrue(proposal["auto_advance"])
        self.proposal_id = proposal["id"]
        positions = []

        def model(bot, raw, timeout):
            details = json.loads(raw.split("\n", 1)[1])
            position = details["outline_position"]
            positions.append(position)
            if positions == [1, 2]:
                return "malformed JSON"
            return json.dumps({"text": f"第{position}段。"})
        self.models.proposal_action = model
        self.tick()
        self.wait_state(lambda state: state["activity"].get("draft", {}).get("state") == "failed")
        self.tick()
        self.assertEqual(positions, [1, 2])
        self.act("start_drafting")
        final = self.wait_state(lambda state: state["activity"]["draft"]["state"] == "complete")
        self.assertEqual(positions, [1, 2, 2])
        self.assertEqual(len(final["paragraphs"]), 2)
        self.assertEqual(final["phase"], "draft")
        self.tick()
        self.assertEqual(self.get()["phase"], "draft")
        self.assertEqual(self.act("finish_draft")["phase"], "reading")

    def test_automatic_notes_share_only_the_same_version_and_scope(self):
        self.switch_to_auto()
        row = self.act("paragraph", text="先备份；后上线。")["paragraphs"][0]["sentences"][0]
        first = {"sentence_id": row["id"], "start": 0, "end": 4, "version": 1,
                 "text": "先备份；", "replacement": "先校验备份；"}
        second = {**first, "start": 4, "end": 8, "text": "后上线。", "replacement": "后试点。"}
        first_id = self.note(row["id"], "校验备份完整性", span=first, suggestion="先校验备份；后上线。")
        self.assertEqual(self.note(row["id"], "补充备份频率", self.other, span=first,
                                   suggestion="先校验备份；后上线。"), first_id)
        second_id = self.note(row["id"], "先进行试点", span=second, suggestion="先备份；后试点。")
        self.assertNotEqual(first_id, second_id)
        self.assertNotIn(self.note(row["id"], "讨论整句"), (first_id, second_id))
        self.act("finish_draft")
        self.store.expire_one(self.proposal_id, time() + 121)
        self.assertEqual(self.get()["active_issue_id"], first_id)

        started = Event()
        release = Event()
        self.addCleanup(self.store.pool.shutdown, wait=True)
        self.addCleanup(release.set)

        def model(bot, raw, timeout):
            started.set()
            release.wait(5)
            return json.dumps({"action": "discuss", "text": "旧上下文的回应"})

        self.models.proposal_action = model
        self.tick()
        self.assertTrue(started.wait(4))
        self.assertEqual(self.note(row["id"], "补充校验要求", span=first, suggestion="先校验备份；后上线。"), first_id)
        current = self.get()
        self.assertEqual(len(current["issues"]), 3)
        self.assertEqual(len(current["issues"][0]["annotation_ids"]), 3)
        self.assertFalse(any(row["state"] == "running" for row in current["activity"].values()))
        release.set()
        self.store.pool.shutdown(wait=True)
        self.assertEqual(self.get()["issues"][0]["messages"], [])

    def test_auto_review_limits_model_scope_and_does_not_requeue_awaiting_issues(self):
        self.switch_to_auto()
        self.act("set_members", member_ids=self.config["member_ids"], include_owner=False)
        first, second = self.act("paragraph", text="先备份。再上线。")["paragraphs"][0]["sentences"]
        accepted = self.note(first["id"], "校验备份")
        pending = self.note(second["id"], "上线前谁确认")
        self.act("finish_draft")
        self.store.expire_one(self.proposal_id, time() + 121)
        self.act("propose", self.writer, issue_id=accepted, kind="replace", text="先校验备份。", basis="避免损坏")
        staged = self.get()["issues"][0]
        self.assertEqual(staged["stances"][self.writer]["stance"], "agree")
        self.act("stance", self.reader, issue_id=accepted, version=1, stance="agree")
        self.assertEqual(self.get()["active_issue_id"], pending)
        self.act("close_issue", issue_id=pending)
        self.tick()
        self.assertEqual(self.get()["phase"], "review_collect")

        requests = []

        def model(bot, raw, timeout):
            requests.append(json.loads(raw.split("\n", 1)[1])["anchors"])
            return json.dumps({"annotations": []})

        self.models.proposal_action = model
        self.tick()
        self.wait_state(lambda state: len(state["activity"]) == 2
                        and all(job["state"] == "complete" for job in state["activity"].values()))
        self.assertEqual([[row["id"] for row in anchors] for anchors in requests], [[first["id"]]] * 2)
        self.store.expire_one(self.proposal_id, time() + 121)
        state = self.get()
        self.assertIsNone(state["active_issue_id"])
        deferred = next(i for i in state["issues"] if i["id"] == pending)
        self.assertEqual((deferred["status"], deferred["close_reason"]), ("awaiting", "no_draft"))
        self.tick()
        self.assertEqual(self.get()["phase"], "frozen")

    def test_auto_issue_gives_next_speaker_a_window_after_previous_timeout(self):
        self.switch_to_auto()
        self.act("set_members", member_ids=self.config["member_ids"], include_owner=False)
        row = self.act("paragraph", text="先备份。")["paragraphs"][0]["sentences"][0]
        issue_id = self.note(row["id"], "明确校验")
        self.act("finish_draft")
        self.store.expire_one(self.proposal_id, time() + 121)
        started, release = Event(), Event()
        self.addCleanup(self.store.pool.shutdown, wait=True)
        self.addCleanup(release.set)

        def model(bot, raw, timeout):
            context = json.loads(raw.split("\n", 1)[1])
            if context["issue"]["proposal"]:
                return json.dumps({"action": "stance", "stance": "agree"})
            if bot["id"] == self.reader:
                started.set()
                release.wait(6)
                return json.dumps({"action": "discuss", "text": "超时发言"})
            return json.dumps({"action": "propose", "kind": "replace",
                               "text": "先备份并校验。", "basis": "避免损坏"})

        self.models.proposal_action = model
        self.tick()
        self.assertTrue(started.wait(4))
        with self.ws.transaction() as db:
            proposal = self.store.read(db, self.proposal_id)
            turn_deadline = proposal.active_turn()["deadline"]
            self.assertGreater(proposal.d["deadline"], turn_deadline)
        self.store.expire_one(self.proposal_id, turn_deadline + 0.1)
        release.set()
        self.tick()
        self.wait_state(lambda state: bool(state["issues"][0]["proposal"]))
        self.tick()
        final = self.wait_state(lambda state: state["active_issue_id"] is None)
        self.assertEqual(final["paragraphs"][0]["sentences"][0]["text"], "先备份并校验。")
        self.assertFalse(any(m["text"] == "超时发言" for m in final["issues"][0]["messages"]))
        self.assertTrue(any(e["action"] == "turn_timeout" and e["issue_id"] == issue_id for e in final["history"]))

    def test_auto_issue_distinguishes_missing_stances_from_missing_material(self):
        self.switch_to_auto()
        self.act("set_members", member_ids=self.config["member_ids"], include_owner=False)
        first, second = self.act("paragraph", text="先备份。再上线。")["paragraphs"][0]["sentences"]
        missing_stances = self.note(first["id"], "明确备份校验")
        missing_material = self.note(second["id"], "确认上线窗口")
        self.act("finish_draft")
        self.store.expire_one(self.proposal_id, time() + 121)
        self.act("propose", self.writer, issue_id=missing_stances, kind="replace",
                 text="先备份并校验。", basis="确认备份可用")
        self.act("close_issue", issue_id=missing_stances)
        self.act("propose", self.writer, issue_id=missing_material, kind="defer",
                 basis="缺少业务高峰时段，无法确定上线窗口")
        self.act("stance", self.reader, issue_id=missing_material, version=1, stance="agree")
        issues = {i["id"]: i for i in self.get()["issues"]}
        self.assertEqual(issues[missing_stances]["close_reason"], "missing_stances")
        self.assertEqual(issues[missing_material]["close_reason"], "missing_material")

    def test_model_context_preserves_latest_argument_and_exact_decision_text(self):
        self.switch_to_auto()
        row = self.act("paragraph", text="保留原始记录。")["paragraphs"][0]["sentences"][0]
        with self.ws.transaction() as db:
            proposal = self.store.read(db, self.proposal_id)
        clock = time()
        for n in range(12):
            proposal.note({"sentence_ids": [row["id"]], "kind": "challenge",
                           "text": f"意见 {n}" + "字" * 700, "basis": "依据" * 150}, self.reader, clock)
        issue = proposal.d["issues"][0]
        issue["messages"] = [{"author_id": self.reader, "text": "复述" * 850, "at": "audit"} for _ in range(6)]
        latest = "最终意见" * 300
        issue["messages"].append({"author_id": self.reader, "text": latest, "at": "audit"})
        original = proposal.anchors([row["id"]])
        edit = {"kind": "replace", "text": "正式修改稿" * 450, "basis": "通过验收",
                "version": 2, "author_id": self.writer, "anchors": original, "voters": [self.writer]}
        issue["proposal"] = edit
        compact = issue_context(proposal, issue, proposal.issue_notes(issue), include_suggestions=False)
        self.assertEqual(compact["anchors"], original)
        self.assertEqual(compact["issue"]["proposal"]["text"], edit["text"])
        self.assertEqual(compact["issue"]["messages"][-1]["text"], latest)
        self.assertEqual(len(compact["issue"]["messages"]), 3)
        self.assertEqual(compact["omitted_annotation_count"], 4)
        self.assertNotIn("anchors", compact["annotations"][0])
        self.assertNotIn("voters", compact["issue"]["proposal"])
        self.assertEqual(len(issue["messages"]), 7)
        vote = {"options": [{**edit, "id": choice, "label": choice} for choice in ("one", "two")]}
        ballot = vote_context(vote)
        self.assertEqual(ballot["anchors"], original)
        self.assertEqual([opt["text"] for opt in ballot["options"]], [edit["text"]] * 2)
        self.assertTrue(all(opt["sentence_ids"] == [row["id"]] for opt in ballot["options"]))
