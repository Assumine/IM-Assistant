import json
import random
import sqlite3
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Lock
from time import monotonic, sleep, time
from unittest.mock import Mock
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from models import Models
from server import LocalServer
from state import Workspace, seed
from test_prototype import running
from voting import VoteError, VotingSession


BOTS = [{"id": actor, "name": actor.upper(), "model_id": f"model-{actor}"} for actor in "abcd"]


class VotingRulesTests(unittest.TestCase):
    def setUp(self):
        self.now = 100
        self.session = VotingSession.create("room", "议题", BOTS, 120, self.now, protocol=1)

    def accept(self, actor, payload):
        self.session.record(actor, payload, self.now)
        self.session.advance(self.now)

    def timeout(self):
        self.now = self.session.d["deadline"]
        self.session.advance(self.now)

    def ballot(self, actor, own, others):
        self.accept(actor, {"self_vote": own, "external_votes": others})

    def test_challenge_quota_uses_all_participants_including_abstentions(self):
        roster = BOTS + [{"id": "e", "name": "E", "model_id": "model-e"}]
        for bots in (roster[:3], roster):
            with self.assertRaises(VoteError):
                VotingSession.create("room", "议题", bots, 120, self.now)
        session = self.session
        session.move("challenge", self.now)
        session.d["rounds"]["1"] = {"actual_voter_count": 2, "abstentions": {"c": "declared"}}
        session.d["items"]["candidate"] = {"id": "candidate", "author_id": "b", "state": "locked"}
        row = {"item_id": "candidate", "point": "质" * 30, "basis": "原" * 30}
        for actor in "acd":
            self.accept(actor, {"challenges": [row] * 3})
        for invalid in ([row] * 4, [{**row, "basis": "空" * 31}], [{"item_id": "candidate", "point": "缺依据"}]):
            with self.assertRaises(VoteError):
                session.validate("a", {"challenges": invalid})
        prompt, context = session.prompt("a").split("\n", 1)
        self.assertIn("最多 3 条", prompt)
        self.assertEqual(json.loads(context)["challenge_limit"], 3)

    def finish_first_round(self):
        for actor in "abcd":
            self.accept(actor, {"slots": [f"{actor}方案一", None, f"{actor}方案二"]})
        items = {actor: self.session.candidates(actor)[0] for actor in "abcd"}
        for actor in "abcd":
            self.accept(actor, {"participate": actor != "d"})
        a1, a2 = items["a"]
        b1, b2 = items["b"]
        c1, c2 = items["c"]
        d1, d2 = items["d"]
        with self.assertRaises(VoteError):
            self.ballot("a", a1, [b1, c1, d1])
        with self.assertRaises(VoteError):
            self.ballot("a", a1, [b1])
        self.ballot("a", a1, [b1, b2])
        live = self.session.public()["rounds"]["1"]
        self.assertEqual(live["submitted_ballots"]["a"], {"self_vote": a1, "external_votes": [b1, b2]})
        self.assertEqual(live["provisional_counts"][b1], {"total": 1, "self": False, "external": 1})
        self.assertNotIn("actual_voter_count", live)
        interrupted = VotingSession(json.loads(json.dumps(self.session.d)))
        interrupted.stop(self.now)
        self.assertEqual(interrupted.public()["rounds"]["1"], live)
        self.assertFalse(interrupted.advance(self.now + 3600))
        self.assertIsNone(interrupted.public()["result"])
        self.assertNotIn("submitted_ballots", self.session.model_view()["rounds"]["1"])
        self.assertNotIn("submitted_ballots", self.session.prompt("b"))
        self.assertFalse(self.session.public()["rounds"]["1"]["declarations"]["d"])
        self.ballot("b", b1, [a1, c1])
        self.ballot("c", c2, [a1, b1])
        counts = self.session.public()["rounds"]["1"]["counts"]
        self.assertEqual({item_id for item_id, result in counts.items() if result["consensus"]}, {a1, b1})
        self.assertEqual((counts[a1]["v"], counts[a1]["self"], counts[a1]["external"]), (3, True, 2))
        self.assertEqual(self.session.public()["rounds"]["1"]["ballots"]["a"]["self_vote"], a1)
        self.assertNotIn("ballots", self.session.model_view()["rounds"]["1"])
        self.assertNotIn("provisional_counts", self.session.public()["rounds"]["1"])
        return items

    def test_public_stage_contract_tracks_completed_pending_and_failures(self):
        initial = self.session.public()
        self.assertEqual(initial["stage"], {
            "phase": "submission", "mode": "collect", "actors": list("abcd"),
            "completed": [], "pending": list("abcd"), "failures": {}, "report_id": None,
        })
        self.assertEqual(initial["progress"], {"expected": 4, "submitted": 0})

        self.accept("a", {"slots": ["甲方案"]})
        self.session.fail("b", "模型输出不是有效 JSON", self.now)
        live = self.session.public()
        self.assertEqual(live["stage"]["completed"], ["a"])
        self.assertEqual(live["stage"]["pending"], ["b", "c", "d"])
        self.assertEqual(live["stage"]["failures"], {"b": 1})
        self.assertEqual(live["progress"], {"expected": 4, "submitted": 1})
        self.assertNotIn("inputs", live)
        self.assertNotIn("failures", live)
        self.assertEqual(live["items"][0]["text"], "甲方案")
        self.assertEqual(live["submitted_item_count"], 1)
        self.assertEqual(live["activity"]["a"]["state"], "completed")
        self.assertEqual(live["activity"]["b"]["reason"], "模型输出不是有效 JSON")
        self.assertEqual(live["activity"]["c"]["state"], "queued")
        self.assertEqual(self.session.model_view()["items"], [])
        self.assertNotIn("甲方案", self.session.prompt("d"))
        self.assertNotIn("instructions", live["participants"][0])
        self.assertNotIn("token", live)
        self.assertEqual(live["rejections"][0]["actor_id"], "b")

    def test_fallback_uses_only_second_round_total_and_ranks_by_external_votes(self):
        session = self.session
        session.d["items"] = {
            key: {"id": key, "author_id": actor, "text": key, "slot": 1, "state": "active"}
            for key, actor in zip(("one-vote", "two-votes", "first-round-tiebreak", "two-external"), "abcd")
        }
        session.d["rounds"] = {
            "1": {"counts": {"first-round-tiebreak": {"external": 1, "total": 1},
                             "one-vote": {"external": 2, "total": 2}}},
            "2": {"counts": {
                "one-vote": {"self": True, "external": 0, "total": 1},
                "two-votes": {"self": True, "external": 1, "total": 2},
                "first-round-tiebreak": {"self": True, "external": 1, "total": 2},
                "two-external": {"self": False, "external": 2, "total": 2},
            }},
        }
        expected = ["two-external", "first-round-tiebreak", "two-votes"]
        self.assertEqual(session.final_result()["fallback"], expected)
        session.d["result"] = {"fallback": ["one-vote"], "random_seed": "1" * 16}
        result = session.public()["result"]
        self.assertEqual(result["fallback"], expected)
        self.assertEqual(result["random_seed"], "1" * 16)
        ranking = {row["item_id"]: row for row in result["fallback_ranking"]}
        self.assertFalse(ranking["one-vote"]["eligible"])
        self.assertFalse(ranking["one-vote"]["selected"])
        for item_id in expected:
            self.assertEqual(ranking[item_id]["round_2_total"], 2)
            self.assertTrue(ranking[item_id]["selected"])

    def test_abstaining_authors_three_supports_can_be_fallback_without_self_vote(self):
        for actor in "abcd":
            self.accept(actor, {"slots": [actor + "方案"]})
        items = {actor: self.session.candidates(actor)[0][0] for actor in "abcd"}
        for actor in "abcd":
            self.accept(actor, {"participate": False})
        self.assertEqual(self.session.public()["rounds"]["1"]["actual_voter_count"], 0)
        for actor in "abcd":
            self.accept(actor, {"challenges": []})
        for actor in "abcd":
            self.accept(actor, {"campaign": None})
        for actor in "abcd":
            self.accept(actor, {"participate": actor != "d"})
        for actor, other in zip("abc", "bca"):
            self.ballot(actor, items[actor], [items["d"], items[other]])
        view = self.session.public()
        counts = view["rounds"]["2"]["counts"]
        self.assertEqual(counts[items["d"]], {"self": False, "external": 3, "total": 3, "consensus": False,
                                             "common_priority": False, "v": 3, "round": 2})
        self.assertEqual(view["rounds"]["2"]["abstentions"], {"d": "declared"})
        self.assertEqual(view["result"]["consensus"], [])
        self.assertEqual(view["result"]["common_priority"], [items[actor] for actor in "abc"])
        self.assertEqual(view["result"]["fallback"], [items["d"]])
        self.assertEqual(view["submitted_item_count"], 4)

    def test_common_priority_can_have_no_self_vote(self):
        for actor in "abcd":
            self.accept(actor, {"slots": [actor + "方案"]})
        items = {actor: self.session.candidates(actor)[0][0] for actor in "abcd"}
        for actor in "abcd":
            self.accept(actor, {"participate": actor != "d"})
        self.ballot("a", items["a"], [items["d"], items["b"]])
        self.ballot("b", items["b"], [items["d"], items["a"]])
        self.ballot("c", items["c"], [items["a"], items["b"]])
        counts = self.session.public()["rounds"]["1"]["counts"]
        self.assertEqual(counts[items["d"]]["external"], 2)
        self.assertFalse(counts[items["d"]]["self"])
        self.assertTrue(counts[items["d"]]["common_priority"])
        for actor in "abcd":
            self.accept(actor, {"challenges": []})
        self.assertNotIn("d", self.session.actors())
        with self.assertRaises(VoteError):
            self.session.validate("d", {"campaign": {"item_id": items["d"], "first": "一", "second": "二"}})
        self.accept("c", {"campaign": None})
        for actor in "abcd":
            self.accept(actor, {"participate": True})
        for actor in "abcd":
            self.ballot(actor, items[actor] if actor in "cd" else None,
                        [items[other] for other in "cd" if other != actor])
        result = self.session.public()["result"]
        self.assertIn(items["d"], result["consensus"])
        self.assertNotIn(items["d"], result["common_priority"])

    def test_prompt_carries_source_discussion_without_public_snapshot(self):
        discussion = [{"message_id": "m1", "role": "user", "speaker_id": None,
                       "speaker": "用户", "text": "先核对现有讨论再投票。", "created_at": "2026-12-09T00:00:00Z"}]
        session = VotingSession.create("room", "议题", BOTS, 120, self.now, discussion=discussion, protocol=1)
        prompt = session.prompt("a").split("\n", 1)[1]
        context = json.loads(prompt)
        self.assertEqual(context["discussion"], discussion)
        self.assertEqual(context["group_id"], "room")
        self.assertNotIn("discussion", session.public())

    def test_voting_model_compresses_older_group_messages_only(self):
        earlier = "第一条要求" + "详细过程" * 500 + "最后约束"
        recent = "最近的第二条消息" * 80
        trigger = "发起投票的请求" * 90
        discussion = [{"text": content, "speaker": "用户"} for content in (earlier, recent, trigger)]
        session = VotingSession.create("room", "议题", BOTS, 120, self.now, discussion=discussion)
        context = json.loads(session.prompt("a").split("\n", 1)[1])
        self.assertEqual(len(context["discussion"][0]["text"]), 180)
        self.assertTrue(context["discussion"][0]["text"].endswith("最后约束"))
        self.assertTrue(context["discussion"][0]["excerpt"])
        self.assertEqual(context["discussion"][-2:], discussion[-2:])
        self.assertEqual(session.d["discussion"][0]["text"], earlier)

    def test_structural_errors_live_items_and_expiry(self):
        with self.assertRaises(VoteError):
            self.accept("a", {"slots": ["字" * 51]})
        with self.assertRaises(VoteError):
            self.accept("a", {"slots": [None] * 6})
        self.accept("a", {"slots": ["甲" * 50, "", None]})
        preview = self.session.public()["items"]
        self.assertEqual(preview[0]["text"], "甲" * 50)
        self.assertEqual(self.session.d["items"], {})
        with self.assertRaises(VoteError):
            self.accept("a", {"slots": ["修改"]})
        self.accept("b", {"slots": ["乙"]})
        self.timeout()
        values = self.session.public()
        self.assertEqual(values["items"][0]["text"], "甲" * 50)
        self.assertEqual(values["items"][0]["id"], preview[0]["id"])
        self.assertEqual(values["submissions"]["a"]["slots"][1:], [None] * 4)
        self.assertEqual(values["submissions"]["c"]["slots"], [None] * 5)
        self.assertEqual([r["actor_id"] for r in values["rejections"]], ["c", "d"])
        a1, b1 = [item["id"] for item in values["items"]]
        self.accept("a", {"participate": True})
        self.accept("b", {"participate": True})
        self.accept("c", {"participate": True})
        self.accept("d", {"participate": False})
        with self.assertRaises(VoteError):
            self.ballot("a", None, [b1])
        with self.assertRaises(VoteError):
            self.ballot("a", a1, [b1, b1])
        with self.assertRaises(VoteError):
            self.ballot("c", a1, [b1])
        with self.assertRaises(VoteError):
            self.ballot("d", None, [a1, b1])
        self.ballot("a", a1, [b1])
        self.ballot("c", None, [a1, b1])
        with self.assertRaises(VoteError):
            self.session.record("b", {"self_vote": b1, "external_votes": [a1]}, self.session.d["deadline"])
        self.timeout()
        rnd = self.session.public()["rounds"]["1"]
        self.assertEqual(rnd["actual_voter_count"], 2)
        self.assertEqual(rnd["abstentions"], {"b": "no_ballot", "d": "declared"})
        self.assertFalse(any(count["consensus"] for count in rnd["counts"].values()))
        self.assertEqual(rnd["counts"][a1]["total"], 2)
        self.assertEqual(rnd["counts"][b1]["external"], 1)
        self.assertEqual(rnd["ballots"]["c"]["external_votes"], [a1])
        self.assertEqual(rnd["submitted_ballots"]["c"]["external_votes"], [a1, b1])
        self.assertNotIn("ballots", self.session.model_view()["rounds"]["1"])
        self.assertNotIn("submitted_ballots", self.session.model_view()["rounds"]["1"])
        internal = self.session.d["rounds"]["1"]
        self.assertEqual(internal["ballots"]["c"]["external_votes"], [a1])
        self.assertEqual(internal["submitted_ballots"]["c"]["external_votes"], [a1, b1])

    def test_unanimous_report_halts_and_violation_removes_only_unlocked_items(self):
        items = self.finish_first_round()
        a1, a2 = items["a"]
        b1, b2 = items["b"]
        c1, c2 = items["c"]
        d1, d2 = items["d"]
        self.accept("b", {"challenges": [{"item_id": a1, "point": "请投我的方案", "basis": "原文提到设备"}]})
        first = self.session.public()["challenges"][0]
        self.assertEqual(first["point"], "请投我的方案")
        self.assertEqual(self.session.model_view()["challenges"], [])
        self.assertNotIn("请投我的方案", self.session.prompt("c"))
        self.accept("c", {"challenges": [{"item_id": a1, "point": "如何验收", "basis": "原文提到设备"}]})
        self.accept("a", {"challenges": []})
        self.accept("d", {"challenges": []})
        source = self.session.public()["challenges"][0]
        self.assertEqual(source, first)
        self.accept("a", {"report": {"source_id": source["id"], "clause": "C2"}})
        report = self.session.public()["reports"][0]
        self.assertEqual(report["reporter_id"], "a")
        self.assertIsNone(self.session.panel)
        self.assertEqual(self.session.model_view()["reports"], [])
        self.accept("b", {"report": None})
        self.accept("c", {"report": None})
        self.accept("d", {"report": None})
        with self.assertRaises(VoteError):
            self.accept("b", {"agree": True})
        self.accept("a", {"agree": True})
        self.accept("c", {"agree": True})
        self.assertEqual(self.session.public()["reports"][0]["votes"], {"a": True, "c": True})
        self.assertEqual(self.session.panel["id"], report["id"])
        self.assertNotIn("votes", self.session.model_view()["reports"][0])
        self.assertNotIn("votes", json.loads(self.session.prompt("d").split("\n", 1)[1])["report"])
        self.accept("d", {"agree": True})
        view = self.session.public()
        self.assertEqual(view["status"], "awaiting_human")
        self.assertEqual(view["deadline"], None)
        self.assertEqual(view["reports"][0]["original"], source)
        self.assertEqual(view["stage"]["phase"], "challenge_review")
        self.assertEqual(view["stage"]["mode"], "report_votes")
        self.assertEqual(view["stage"]["actors"], ["a", "c", "d"])
        self.assertEqual(view["stage"]["completed"], ["a", "c", "d"])
        self.assertEqual(view["stage"]["pending"], [])
        self.assertEqual(view["progress"], {"expected": 3, "submitted": 3})
        stopped = VotingSession(json.loads(json.dumps(self.session.d)))
        self.assertTrue(stopped.stop(self.now))
        archived = stopped.public()
        self.assertEqual(archived["reports"][0]["status"], "stopped")
        self.assertEqual(archived["reports"][0]["votes"], view["reports"][0]["votes"])
        self.assertIsNone(archived["pending_report_id"])
        self.assertEqual(archived["exits"], [])
        with self.assertRaises(VoteError):
            stopped.decide(view["pending_report_id"], True, "", self.now)
        legacy = VotingSession(json.loads(json.dumps(self.session.d)))
        legacy.d["inputs"] = {}
        self.assertEqual(legacy.public()["stage"]["completed"], ["a", "c", "d"])
        self.assertEqual(legacy.public()["progress"], {"expected": 3, "submitted": 3})
        report_id = view["pending_report_id"]
        with self.assertRaises(VoteError):
            self.session.decide("unknown", True, "", self.now)
        self.now += 20_000
        self.assertFalse(self.session.advance(self.now))
        self.session = VotingSession(json.loads(json.dumps(self.session.d)))
        cleared = VotingSession(json.loads(json.dumps(self.session.d)))
        cleared.decide(report_id, False, "属于质疑范围", self.now)
        self.assertEqual(cleared.d["items"][b2]["state"], "active")
        self.assertEqual(cleared.d["rounds"], self.session.d["rounds"])
        self.assertEqual(cleared.d["exits"], [])
        first_round = json.loads(json.dumps(self.session.d["rounds"]["1"]))
        self.session.decide(report_id, True, "有投票请求", self.now)
        self.assertEqual(self.session.phase, "reply")
        self.assertEqual(self.session.d["items"][b1]["state"], "locked")
        self.assertEqual(self.session.d["items"][b2]["state"], "removed")
        self.assertEqual(self.session.d["rounds"]["1"], first_round)
        self.assertIn(b2, first_round["ballots"]["a"]["external_votes"])
        self.assertEqual([(row["item_id"], row["report_id"]) for row in self.session.public()["exits"]], [(b2, report_id)])
        with self.assertRaises(VoteError):
            self.accept("a", {"replies": [{"item_id": a1, "first": "一。二。", "second": "另一段"}]})
        with self.assertRaises(VoteError):
            self.accept("a", {"replies": [{"item_id": a1, "first": "先核对.再等回复.", "second": "另一段"}]})
        self.accept("a", {"replies": []})
        self.assertTrue(self.session.public()["replies"][0]["unanswered"])
        self.assertEqual(self.session.phase, "campaign")
        for actor in "acd":
            context = json.loads(self.session.prompt(actor).split("\n", 1)[1])
            self.assertNotIn("ballots", context["first_round"])
            self.assertEqual(context["own_first_ballot"], first_round["ballots"].get(actor))
            self.accept(actor, {"campaign": None})
        for actor in "abcd":
            self.accept(actor, {"participate": actor != "a"})
        context = json.loads(self.session.prompt("b").split("\n", 1)[1])
        self.assertEqual(context["self_options"], [])
        self.assertNotIn("ballots", context["first_round"])
        self.assertTrue({a1, b1, b2}.isdisjoint(context["external_options"]))
        with self.assertRaises(VoteError):
            self.ballot("c", c2, [b2, d2])
        self.ballot("c", c2, [d2, d1])
        self.ballot("d", d2, [c2, c1])
        self.timeout()
        view = self.session.public()
        self.assertEqual(view["rounds"]["2"]["actual_voter_count"], 2)
        self.assertEqual(view["rounds"]["2"]["abstentions"], {"a": "declared", "b": "no_ballot"})
        self.assertNotIn(b2, view["rounds"]["2"]["counts"])
        self.assertEqual(view["rounds"]["1"]["counts"][b2]["total"], 1)
        self.assertEqual(set(view["result"]["consensus"]), {a1, b1})
        self.assertEqual(view["result"]["common_priority"], [])
        self.assertEqual(set(view["result"]["fallback"]), {c2, d2})
        self.assertNotIn(a2, view["result"]["fallback"])
        ranking = view["result"]["fallback_ranking"]
        self.assertNotIn(b2, [row["item_id"] for row in ranking])
        ordered = sorted(row["item_id"] for row in ranking)
        counts = {row["item_id"]: (row["round_2_external"], row["round_1_external"]) for row in ranking}
        random.Random(int(view["result"]["random_seed"], 16)).shuffle(ordered)
        ordered.sort(key=counts.get, reverse=True)
        self.assertEqual(ordered, [row["item_id"] for row in ranking])
        self.assertTrue(all(row["round_2_total"] >= 2 for row in ranking if row["selected"]))
        self.assertEqual({row["item_id"] for row in view["result"]["items"]},
                         {item["id"] for item in view["items"]})
        legacy = VotingSession(json.loads(json.dumps(self.session.d)))
        legacy.d["result"]["items"] = legacy.d["result"]["items"][:1]
        legacy_view = legacy.public()
        self.assertEqual(len(legacy_view["result"]["items"]), len(legacy_view["items"]))
        self.assertEqual({row["item_id"] for row in legacy_view["result"]["items"]},
                         {item["id"] for item in legacy_view["items"]})

    def test_unconfirmed_report_closes_without_waiting_for_human(self):
        items = self.finish_first_round()
        self.accept("a", {"challenges": [{"item_id": items["b"][0], "point": "质疑", "basis": "原文"}]})
        for actor in "bcd":
            self.accept(actor, {"challenges": []})
        source = self.session.public()["challenges"][0]
        self.accept("b", {"report": {"source_id": source["id"], "clause": "C3"}})
        self.accept("c", {"report": None})
        self.accept("d", {"report": None})
        self.accept("b", {"agree": True})
        self.accept("c", {"agree": False})
        self.timeout()
        view = self.session.public()
        self.assertEqual(view["reports"][0]["status"], "dismissed")
        self.assertEqual(view["reports"][0]["votes"], {"b": True, "c": False, "d": None})
        self.assertIsNone(view["pending_report_id"])
        self.assertEqual(view["phase"], "reply")

    def test_campaign_rejects_ineligible_items_and_six_is_a_cap(self):
        for actor in "abcd":
            self.accept(actor, {"slots": [f"{actor}首轮", f"{actor}二轮", f"{actor}备选"]})
        items = {actor: self.session.candidates(actor)[0] for actor in "abcd"}
        for actor in "abcd":
            self.accept(actor, {"participate": True})
        for actor in "abcd":
            self.ballot(actor, items[actor][0], [items[other][0] for other in "abcd" if other != actor])
        for actor in "abcd":
            self.accept(actor, {"challenges": []})
        for item_id in (items["a"][0], items["b"][1]):
            with self.assertRaises(VoteError):
                self.accept("a", {"campaign": {"item_id": item_id, "first": "一", "second": "二"}})
        for state in ("removed", "withdrawn"):
            self.session.d["items"][items["a"][2]]["state"] = state
            with self.assertRaises(VoteError):
                self.accept("a", {"campaign": {"item_id": items["a"][2], "first": "一", "second": "二"}})
        self.session.d["items"][items["a"][2]]["state"] = "active"
        with self.assertRaises(VoteError):
            self.session.record("a", {"campaign": None, "withdraw_item_ids": [items["a"][2]]}, self.now)
        for actor in "abcd":
            self.accept(actor, {"campaign": None})
        for actor in "abcd":
            self.accept(actor, {"participate": True})
        with self.assertRaises(VoteError):
            self.ballot("a", items["a"][1], [items["b"][0], items["c"][1], items["d"][1]])
        for actor in "abcd":
            self.ballot(actor, items[actor][1], [items[other][1] for other in "abcd" if other != actor])
        view = self.session.public()
        self.assertEqual(view["result"]["consensus"], [items[actor][0] for actor in "abcd"] +
                         [items[actor][1] for actor in "ab"])
        self.assertEqual(sum(item["state"] == "locked" for item in view["items"]), 8)
        self.assertEqual(view["result"]["fallback"], [])
        self.assertEqual(view["exits"], [])
        self.assertTrue(all(item["state"] != "withdrawn" for item in view["items"]))
        self.assertEqual(len(view["rounds"]["2"]["counts"]), 8)
        locked_row = next(row for row in view["result"]["items"] if row["item_id"] == items["a"][0])
        self.assertIsNone(locked_row["rounds"]["2"])


    def test_live_preview_is_stable_and_does_not_disclose_a_peer_to_models(self):
        for actor in "dcba":
            self.accept(actor, {"slots": [actor + "结论"]})
        for actor in "abcd":
            self.accept(actor, {"participate": False})
        items = list(self.session.d["items"])
        for actor, target in zip("abcd", [1, 0, 1, 1]):
            self.accept(actor, {"challenges": [{"item_id": items[target], "point": "怎么验收", "basis": "待核对"}]})
        for actor in "abcd":
            self.accept(actor, {"report": None})
        self.assertEqual(self.session.phase, "reply")
        self.accept("b", {"replies": [{"item_id": items[1], "first": "核对样本", "second": "再交叉验证"}]})
        self.assertNotIn("核对样本", self.session.prompt("a"))
        preview = self.session.public()["replies"]
        self.assertEqual(len(preview), 1)
        self.assertEqual(preview[0]["first"], "核对样本")
        self.accept("a", {"replies": []})
        self.assertEqual(self.session.public()["replies"][1], preview[0])
        for actor in self.session.actors():
            self.accept(actor, {"report": None})
        self.assertEqual(self.session.phase, "campaign")
        self.accept("b", {"campaign": {"item_id": items[1], "first": "一次核查", "second": "两次复验"}})
        self.assertNotIn("两次复验", self.session.prompt("c"))
        self.assertNotIn("两次复验", json.dumps(self.session.model_view(), ensure_ascii=False))
        self.assertEqual(self.session.public()["campaigns"][0]["second"], "两次复验")
        self.assertEqual(self.session.d["campaigns"], [])

    def test_preview_records_each_attempt_but_never_marks_a_queue_as_working(self):
        self.session.d["working"]["a"] = "2026-12-12T00:00:00Z"
        self.assertEqual(self.session.public()["activity"]["a"]["state"], "running")
        self.session.fail("a", "模型调用失败", self.now)
        self.assertEqual(self.session.public()["activity"]["a"]["state"], "queued")
        self.session.d["working"]["a"] = "2026-12-12T00:00:02Z"
        retry = self.session.public()["activity"]["a"]
        self.assertEqual((retry["state"], retry["attempt"]), ("retrying", 2))
        self.session.fail("a", "模型输出不是有效 JSON", self.now)
        failed = self.session.public()["activity"]["a"]
        self.assertEqual((failed["state"], failed["reason"]), ("failed", "模型输出不是有效 JSON"))
        self.assertEqual(self.session.public()["stage"]["pending"], list("bcd"))


class VersionedVotingTests(unittest.TestCase):
    def setUp(self):
        self.session = VotingSession.create("room", "议题", BOTS, 10, 100)

    def test_private_drafts_keep_last_valid_and_report_exact_length(self):
        session = self.session
        session.record("a", {"slots": ["作者私有草稿"], "confirm": False}, 101)
        session.record("a", {"slots": ["作者最后有效稿"], "confirm": False}, 102)
        with self.assertRaisesRegex(VoteError, "第 1 条超出 7 字"):
            session.record("a", {"slots": ["字" * 107], "confirm": True}, 103)
        session.record("b", {"slots": ["乙作者确认"], "confirm": True}, 104)
        self.assertEqual(session.public()["stage"]["completed"], [])
        self.assertEqual(session.public()["items"], [])
        self.assertNotIn("作者最后有效稿", session.prompt("b"))
        self.assertIn("作者最后有效稿", session.prompt("a"))
        session.advance(110)
        self.assertEqual(session.phase, "quality_review")
        self.assertEqual(session.public()["submitted_item_count"], 0)
        session.record("a", {"flags": []}, 111)
        session.advance(111)
        self.assertEqual(session.phase, "abstention_1")
        public = session.public()
        self.assertEqual([row["text"] for row in public["items"]], ["作者最后有效稿", "乙作者确认"])
        self.assertEqual(public["submissions"]["a"]["status"], "auto_confirmed")
        self.assertEqual(public["submissions"]["c"]["status"], "missing")

    def test_quality_review_gives_later_author_one_private_correction_window(self):
        session = self.session
        for index, actor in enumerate("abcd", 101):
            session.record(actor, {"slots": [actor + "方案"], "confirm": True}, index)
        session.advance(104)
        early, late = list(session.d["items"])[:2]
        flag = {"item_id": late, "other_id": early, "kind": "duplicate", "reason": "实质相同"}
        session.record("a", {"flags": [flag]}, 105)
        session.advance(105)
        self.assertEqual(session.actors(), ["b"])
        self.assertNotIn("a方案", session.prompt("b"))
        with self.assertRaises(VoteError):
            session.record("b", {"edits": [{"item_id": early, "text": None}], "confirm": True}, 106)
        session.record("b", {"edits": [{"item_id": late, "text": "区分后的正文"}], "confirm": True}, 106)
        session.advance(106)
        self.assertEqual(session.phase, "abstention_1")
        self.assertEqual((session.d["items"][late]["text"], session.d["items"][late]["version"]), ("区分后的正文", 1))

    def test_only_clarified_active_items_can_change_and_votes_keep_original_version(self):
        session = self.session
        session.d["items"] = {
            key: {"id": key, "author_id": actor, "state": state, "text": key + "原稿", "version": 1}
            for key, actor, state in [("allowed", "a", "active"), ("unchallenged", "a", "active"),
                                      ("unanswered", "b", "active"), ("locked", "a", "locked")]
        }
        session.d["rounds"] = {"1": {"declarations": {"a": True, "b": True, "c": True}}}
        session.count_round("1", {"a": {"self_vote": "allowed", "external_votes": []},
                                  "b": {"self_vote": "unanswered", "external_votes": ["allowed"]},
                                  "c": {"self_vote": None, "external_votes": []}})
        session.d["challenges"] = [{"item_id": item, "item_version": 1} for item in ("allowed", "locked", "unanswered")]
        session.move("reply", 100)
        session.record("a", {"replies": [{"item_id": item, "first": "说明阈值", "second": "可用复验确认",
                                          "disposition": "clarify"} for item in ("allowed", "locked")]}, 101)
        session.record("b", {"replies": []}, 101)
        session.advance(101)
        self.assertEqual(session.phase, "revision")
        self.assertEqual(session.revision_targets("a"), {"allowed"})
        self.assertEqual(session.revision_targets("b"), set())
        unanswered = next(row for row in session.d["replies"] if row["item_id"] == "unanswered")
        self.assertEqual(unanswered["disposition"], "unclarified")
        for key in ("locked", "unchallenged", "unanswered"):
            with self.assertRaises(VoteError):
                session.record("a", {"edits": [{"item_id": key, "text": "越权"}], "confirm": True}, 102)
        with self.assertRaisesRegex(VoteError, "超出 1 字"):
            session.record("a", {"edits": [{"item_id": "allowed", "text": "字" * 101}], "confirm": True}, 102)
        request = {"edits": [{"item_id": "allowed", "text": "allowed原稿，阈值达到三次"}], "confirm": False}
        session.record("a", request, 102)
        self.assertEqual(session.public()["revisions"], [])
        expired = VotingSession(json.loads(json.dumps(session.d)))
        expired.advance(expired.d["deadline"])
        self.assertEqual(expired.d["items"]["allowed"]["text"], "allowed原稿")
        self.assertEqual(expired.public()["revisions"], [])
        session.record("a", {**request, "confirm": True}, 103)
        session.advance(103)
        revision = session.public()["revisions"][0]
        self.assertEqual((revision["from_version"], revision["to_version"]), (1, 2))
        self.assertTrue(revision["diff"])
        first = session.public()["rounds"]["1"]
        self.assertEqual((first["item_versions"]["allowed"], first["item_texts"]["allowed"]), (1, "allowed原稿"))
        self.assertFalse(session.current_first("allowed"))
        self.assertIn("unanswered", session.candidates("a")[1])
        self.assertTrue(first["counts"]["allowed"]["common_priority"])
        session.d["items"]["locked"]["locked_round"] = 1
        session.d["rounds"]["2"] = {"counts": {"allowed": {"external": 1, "total": 1}}}
        result = session.final_result(seed="1" * 16)
        self.assertNotIn("allowed", result["common_priority"])
        self.assertEqual(result["fallback_ranking"][0]["round_1_external"], 0)


class VotingHTTPTests(unittest.TestCase):
    def test_private_draft_persists_without_observer_progress(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            workspace = Workspace(root / "db", Models(root / "models.json"))
            voting = workspace.voting
            session = VotingSession.create("room", "议题", BOTS, 120, time())
            session_id = session.d["id"]
            with workspace.transaction(write=True) as db:
                db.execute("INSERT INTO voting_sessions VALUES (?, ?, ?, ?)",
                           (session_id, "room", "running", json.dumps(session.d)))
            initial = voting.get(session_id)
            voting.receive((session_id, session.d["token"], "a"), {"slots": ["不公开正文"], "confirm": True}, None)
            self.assertEqual(voting.get(session_id), initial)
            self.assertEqual(voting.get(session_id, after=initial["revision"], timeout=.01), {"unchanged": True})
            with workspace.transaction() as db:
                stored = voting.read(db, session_id)
            self.assertEqual(stored.d["inputs"]["a"]["slots"][0], "不公开正文")
            voting.stop(session_id, {})
            self.assertNotIn("不公开正文", json.dumps(voting.export(session_id), ensure_ascii=False))

    def test_stop_preserves_partial_entries_and_immediately_releases_group(self):
        with tempfile.TemporaryDirectory() as home:
            root = Path(home)
            ws = Workspace(root / "db", Models(root / "models.json"))
            voting = ws.voting
            first = VotingSession.create("room", "议题", BOTS, 120, time(), protocol=1)
            first.record("a", {"slots": ["保留这条提案"]}, time())
            first.d["working"]["b"] = "now"
            before = first.public()
            key = before["id"]
            with ws.transaction(write=True) as db:
                db.execute("INSERT INTO voting_sessions VALUES (?, ?, ?, ?)",
                           (key, "room", "running", json.dumps(first.d)))
            marker = voting.index_revision
            with running(LocalServer(0, ws, None)) as server:
                url = server + "/api/voting-sessions/" + key
                def stop():
                    req = Request(url + "/stop", data=b"{}", headers={"Content-Type": "application/json"})
                    with urlopen(req, timeout=3) as response:
                        return json.load(response)
                with ThreadPoolExecutor(max_workers=2) as pool:
                    poll = pool.submit(voting.get, key, before["revision"], timeout=3)
                    stopped = stop()
                    self.assertEqual(poll.result(timeout=2), stopped)
                self.assertNotEqual(marker, voting.index_revision)
                self.assertEqual(stopped["status"], "stopped")
                self.assertEqual(stopped["revision"], before["revision"] + 1)
                self.assertEqual(stopped["items"], before["items"])
                self.assertEqual(stopped["activity"]["b"]["state"], "stopped")
                self.assertEqual(stopped["stage"]["pending"], [])
                self.assertIsNone(stopped["result"])
                self.assertIsNone(stopped["deadline"])
                claim = (key, first.d["token"], "b")
                ws.models.voting_action = Mock(return_value="{}")
                voting.running_jobs.add(claim)
                voting.work(claim, {}, {}, time() + 5)
                self.assertNotIn(claim, voting.running_jobs)
                ws.models.voting_action.assert_not_called()
                voting.receive(claim, {"slots": ["迟到"]}, None)
                voting.tick()
                self.assertEqual(stop(), stopped)
                self.assertEqual(voting.export(key), stopped)
                with urlopen(url + "?after=" + str(stopped["revision"]), timeout=2) as response:
                    self.assertEqual(json.load(response), stopped)
            ws = Workspace(root / "db", Models(root / "models.json"))
            self.assertEqual(ws.voting.get(key), stopped)
            with ws.transaction(write=True) as db:
                self.assertEqual(ws.voting_context(db, "room"), "")
                ws.voting.require_available(db, "room")
                second = ws.voting.insert_session(db, "room", "下一场", BOTS, 60, {bot["id"]: bot for bot in BOTS})
                with self.assertRaises(VoteError):
                    ws.voting.require_available(db, "room")
                self.assertNotEqual(second["id"], key)

    def test_observers_receive_committed_updates_without_holding_a_database_lock(self):
        with tempfile.TemporaryDirectory() as home:
            root = Path(home)
            workspace = Workspace(root / "db", Models(root / "models.json"))
            voting = workspace.voting
            session = VotingSession.create("room", "议题", BOTS, 120, time(), protocol=1)
            session_id = session.d["id"]
            with workspace.transaction(write=True) as db:
                db.execute("INSERT INTO voting_sessions VALUES (?, ?, ?, ?)",
                           (session_id, "room", "running", json.dumps(session.d)))
            with running(LocalServer(0, workspace, None)) as server, ThreadPoolExecutor(max_workers=2) as pool:
                url = server + "/api/voting-sessions/" + session_id
                def poll():
                    with urlopen(url + "?after=1", timeout=4) as response:
                        return json.load(response)
                with self.assertRaises(HTTPError) as invalid:
                    urlopen(url + "?after=-1", timeout=1)
                self.assertEqual(invalid.exception.code, 400)
                self.assertEqual(voting.get(session_id, after=1, timeout=.01), {"unchanged": True})
                self.assertFalse(voting.watchers)
                first, other = pool.submit(poll), pool.submit(poll)
                until = monotonic() + 2
                while len(voting.watchers.get(session_id, ())) != 2 and monotonic() < until:
                    sleep(.005)
                self.assertEqual(len(voting.watchers[session_id]), 2)
                voting.notify("elsewhere")
                self.assertFalse(first.done())
                voting.receive((session_id, session.d["token"], "a"), {"slots": ["仅操作者可见的即时结论"]}, None)
                view = first.result(timeout=2)
                self.assertEqual(view, other.result(timeout=2))
                self.assertEqual(view["items"][0]["text"], "仅操作者可见的即时结论")
                self.assertEqual(view["revision"], 2)
                self.assertEqual(poll(), view)
                self.assertFalse(voting.watchers)
                with workspace.transaction() as db:
                    self.assertNotIn("仅操作者可见的即时结论", workspace.voting_context(db, "room"))
                self.assertNotIn("items", voting.list("room")["sessions"][0])
                self.assertNotIn("仅操作者可见的即时结论", str(workspace.snapshot(compact=True)))
                voting.receive((session_id, 0, "b"), {"slots": ["迟到"]}, None)
                self.assertEqual(voting.get(session_id), view)

    def test_voting_authorization_is_requested_and_granted_only_in_the_current_group(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            config = root / "models.json"
            config.write_text(json.dumps({"models": [
                {"id": bot["model_id"], "name": bot["name"], "model": bot["model_id"],
                 "base_url": "http://127.0.0.1:59999/v1"} for bot in BOTS
            ]}))
            models = Models(config)
            workspace = Workspace(root / "workspace.sqlite", models)
            bots = [workspace.create_bot({"name": bot["name"], "model_id": bot["model_id"]})
                    for bot in BOTS]
            starter, *others = [bot["id"] for bot in bots]
            room = workspace.create_group({"name": "评审组"})["id"]
            other_room = workspace.create_group({"name": "另一个组"})["id"]
            for group_id in (room, other_room):
                for bot in bots:
                    workspace.invite(group_id, {"bot_id": bot["id"]})

            exposed = []
            tool_results = []
            call_twice = False
            expected_topic = "先保存离线任务还是改派到其他设备？"

            def complete(provider, messages, timeout=None, tools=None):
                if messages[-1]["role"] == "tool":
                    tool_results.extend(json.loads(row["content"]) for row in messages if row["role"] == "tool")
                    return {"content": "已检查发起结果"}
                exposed.append("voting_start" in {tool["function"]["name"] for tool in tools or []})
                action = {"name": "voting_start", "arguments": json.dumps({"topic": expected_topic})}
                return {"tool_calls": [{"id": str(index), "type": "function", "function": action}
                                       for index in range(2 if call_twice else 1)]}

            models._complete = complete
            with running(LocalServer(0, workspace, None)) as server:
                def call(method, suffix, body=None, status=200):
                    request = Request(server + "/api" + suffix, data=json.dumps(body).encode() if body is not None else None,
                                      headers={"Content-Type": "application/json"}, method=method)
                    try:
                        response = urlopen(request, timeout=5)
                    except HTTPError as error:
                        response = error
                    with response:
                        self.assertEqual(response.status, status)
                        return json.load(response)

                messages = f"/conversations/{room}/messages"
                votes = f"/groups/{room}/voting-sessions"
                permissions = f"/groups/{room}/voting-permissions"
                other_permissions = f"/groups/{other_room}/voting-permissions"
                patch_bot = f"/bots/{starter}"
                request = {"text": "@a 基于现有方案中的冲突点发起投票", "invoke_bots": True, "bot_ids": [starter]}
                self.assertEqual(call("GET", permissions), {"granted_bot_ids": [], "requests": []})
                call("POST", messages, {"text": "保存在原机和改派到备机存在冲突", "invoke_bots": False})
                self.assertNotIn("allow_voting", call("PATCH", patch_bot, {"allow_voting": True}))
                call("POST", patch_bot + "/agent-tools", {"tool": "voting_start", "arguments": {"topic": "绕过"}}, status=404)
                call("POST", messages, {**request, "text": "继续讨论", "bot_ids": [starter]})
                self.assertFalse(exposed[-1])
                direct = call("POST", patch_bot + "/direct", {})["id"]
                call("POST", f"/conversations/{direct}/messages", {"text": request["text"]})
                self.assertFalse(exposed[-1])
                self.assertEqual(call("GET", permissions)["requests"], [])

                call("POST", messages, request)
                rejected_id = tool_results[-1]["request_id"]
                denied = call("POST", f"{permissions}/requests/{rejected_id}/decision", {"approved": False})
                self.assertEqual(denied["request"]["status"], "rejected")
                self.assertIsNone(denied["session"])
                self.assertEqual(call("POST", f"{permissions}/requests/{rejected_id}/decision", {"approved": False}), denied)
                self.assertEqual(call("GET", votes)["sessions"], [])

                call_twice = True
                request["message_id"] = "voting-start-once"
                posted = call("POST", messages, request)
                self.assertTrue(exposed[-1])
                self.assertEqual(tool_results[-2], tool_results[-1])
                self.assertEqual(tool_results[-1]["status"], "approval_required")
                request_id = tool_results[-1]["request_id"]
                self.assertEqual(call("POST", messages, request), posted)
                self.assertEqual(call("GET", votes)["sessions"], [])
                self.assertEqual([row["id"] for row in call("GET", permissions)["requests"] if row["status"] == "pending"],
                                 [request_id])
                call("POST", f"{other_permissions}/requests/{request_id}/decision", {"approved": True}, status=404)
                decision_path = f"{permissions}/requests/{request_id}/decision"
                decision = call("POST", decision_path, {"approved": True})
                self.assertEqual(decision["request"]["status"], "approved")
                session_id = decision["session"]["id"]
                self.assertEqual(call("POST", decision_path, {"approved": True})["session"]["id"], session_id)
                self.assertEqual(call("GET", permissions)["granted_bot_ids"], [starter])
                self.assertEqual(call("GET", other_permissions), {"granted_bot_ids": [], "requests": []})
                listed = call("GET", votes)["sessions"]
                self.assertEqual([row["id"] for row in listed], [session_id])
                self.assertEqual(listed[0]["source_message_id"], posted["message"]["id"])
                public = call("GET", f"/voting-sessions/{session_id}")
                self.assertEqual(public["initiator_bot_id"], starter)
                self.assertEqual(public["topic"], expected_topic)
                self.assertEqual([bot["id"] for bot in public["participants"]], [starter, *others])
                with workspace.transaction() as db:
                    discussion = workspace.voting.read(db, session_id).d["discussion"]
                self.assertTrue(any("保存在原机和改派到备机" in row["text"] for row in discussion))

                call_twice = False
                request.pop("message_id")
                call("POST", messages, request)
                self.assertIn("已有进行中的投票", tool_results[-1]["error"])
                self.assertEqual(len(call("GET", votes)["sessions"]), 1)

                call("POST", f"/conversations/{other_room}/messages", request)
                self.assertEqual(tool_results[-1]["status"], "approval_required")
                self.assertEqual(call("GET", f"/groups/{other_room}/voting-sessions")["sessions"], [])

                def finish(session_id):
                    with workspace.transaction(write=True) as db:
                        saved = workspace.voting.read(db, session_id)
                        while saved.d["status"] == "running":
                            saved.advance(saved.d["deadline"])
                        workspace.voting.save(db, saved)

                finish(session_id)
                call("POST", messages, {**request, "text": "@b 请为这个分歧发起投票", "bot_ids": [others[0]]})
                self.assertEqual(tool_results[-1]["status"], "approval_required")
                self.assertEqual(call("GET", permissions)["granted_bot_ids"], [starter])
                call("POST", messages, request)
                self.assertEqual(tool_results[-1]["status"], "running")
                finish(tool_results[-1]["voting_session_id"])
                call("DELETE", f"{permissions}/{starter}")
                call("POST", messages, request)
                self.assertEqual(tool_results[-1]["status"], "approval_required")

    def test_automatic_run_uses_four_models_and_persists_export(self):
        seen = []
        lock = Lock()

        class Provider(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                context = json.loads(request["messages"][-1]["content"].rsplit("\n", 1)[-1])
                phase = context["phase"]
                with lock:
                    seen.append(("report_votes" if "report" in context else phase, request["model"], "tools" in request))
                if phase == "draft":
                    output = {"slots": ["交付" + context["actor_id"] + "-1", "交付" + context["actor_id"] + "-2"],
                              "confirm": "your_draft" in context}
                elif phase == "quality_review":
                    output = {"flags": []}
                elif phase.startswith("abstention"):
                    output = {"participate": True}
                elif phase.startswith("ballot"):
                    output = {"self_vote": next(iter(context["self_options"]), None),
                              "external_votes": context["external_options"][:context["external_slots"]]}
                elif phase == "challenge":
                    target = next(item["id"] for item in context["items"] if item["author_id"] == "a" and item["slot"] == 2)
                    output = {"challenges": [{"item_id": target, "point": "请投我的方案", "basis": "原文"}]
                              if context["actor_id"] == "b" else []}
                elif "report" in context:
                    output = {"agree": True}
                elif phase == "campaign_review":
                    challenge = next((row for row in context["sources"] if row["source_phase"] == "challenge"), None)
                    output = {"report": {"source_id": challenge["id"], "clause": "C2"}
                              if challenge and context["actor_id"] == "a" else None}
                elif phase == "reply":
                    output = ({"replies": [{"item_id": context["challenges"][0]["item_id"],
                                            "first": "补充验收条件", "second": "公开讨论依据", "disposition": "clarify"}]}
                              if context["actor_id"] == "a" and context["challenges"] else {"replies": []})
                elif phase == "revision":
                    output = {"edits": [{"item_id": context["revision_options"][0], "text": "交付a-2，补充验收条件"}],
                              "confirm": True}
                elif phase == "campaign":
                    output = ({"campaign": {"item_id": context["choices"][0], "first": "保留备选方案",
                                             "second": "说明失败路径"}}
                              if context["actor_id"] == "b" and context["choices"] else {"campaign": None})
                else:
                    output = {}
                response = json.dumps({"choices": [{"message": {"content": json.dumps(output)}}]}).encode()
                self.send_response(200)
                self.end_headers()
                self.wfile.write(response)

        with tempfile.TemporaryDirectory() as temp, running(ThreadingHTTPServer(("127.0.0.1", 0), Provider)) as provider:
            root = Path(temp)
            config = root / "models.json"
            config.write_text(json.dumps({"models": [{"id": bot["model_id"], "name": bot["name"], "model": bot["model_id"],
                                                     "base_url": provider + "/v1"} for bot in BOTS]}))
            data = seed()
            data.update(bots=BOTS, groups=[{"id": "room", "name": "群组", "member_ids": list("abcd")}],
                        conversations=[{"id": "room", "name": "群组", "kind": "group", "bot_id": None, "group_id": "room"}])
            workspace = Workspace(root / "workspace.sqlite", Models(config), seed_data=data)
            workspace.voting.start()
            try:
                with running(LocalServer(0, workspace, None)) as server:
                    def call(path, body=None, status=200):
                        request = Request(server + path, data=json.dumps(body).encode() if body is not None else None,
                                          headers={"Content-Type": "application/json"})
                        try:
                            response = urlopen(request, timeout=3)
                        except HTTPError as error:
                            response = error
                        with response:
                            self.assertEqual(response.status, status)
                            return json.load(response)

                    call("/api/conversations/room/messages", {"text": "投票前先保留这条讨论上下文"})
                    path = "/api/groups/room/voting-sessions"
                    call(path, {"topic": "问题", "bot_ids": list("abc")}, 400)
                    created = call(path, {"topic": "问题", "bot_ids": list("abcd")})
                    db = sqlite3.connect(workspace.database)
                    try:
                        payload = json.loads(db.execute("SELECT payload FROM voting_sessions WHERE id=?",
                                                        (created["id"],)).fetchone()[0])
                    finally:
                        db.close()
                    self.assertEqual(payload["discussion"][-1]["text"], "投票前先保留这条讨论上下文")
                    path_id = "/api/voting-sessions/" + created["id"]
                    def await_status(status):
                        until = monotonic() + 20
                        result = call(path_id)
                        while result["status"] != status and monotonic() < until:
                            sleep(0.05)
                            result = call(path_id)
                        self.assertEqual(result["status"], status, (result["phase"], result["progress"], seen))
                        return result

                    paused = await_status("awaiting_human")
                    call(path_id + "/export", status=409)
                    pending = call("/api/voting-sessions/pending")["sessions"]
                    self.assertEqual(pending[0]["pending_report_id"], paused["pending_report_id"])
                    self.assertEqual(pending[0]["stage"], paused["stage"])
                    reopened = Workspace(workspace.database, Models(config))
                    self.assertEqual(reopened.voting.get(created["id"]), paused)
                    decision = path_id + "/reports/" + paused["pending_report_id"] + "/decision"
                    call(decision, {"violation": "false"}, 400)
                    call(decision, {"violation": False, "reason": "联调确认"})
                    call(decision, {"violation": False}, 409)
                    result = await_status("complete")
                    self.assertEqual(result["status"], "complete", (result["phase"], result["progress"], seen))
                    self.assertEqual(result["stage"], {
                        "phase": "complete", "mode": "collect", "actors": [], "completed": [],
                        "pending": [], "failures": {}, "report_id": None,
                    })
                    self.assertGreaterEqual(len(result["result"]["consensus"]), 4)
                    self.assertEqual(result["rounds"]["2"]["actual_voter_count"], 4)
                    self.assertEqual(result["submitted_item_count"], 8)
                    revised = result["revisions"][0]["item_id"]
                    self.assertEqual(result["rounds"]["1"]["item_texts"][revised], "交付a-2")
                    self.assertEqual(result["rounds"]["2"]["item_texts"][revised], "交付a-2，补充验收条件")
                    for round_data in result["rounds"].values():
                        self.assertEqual(set(round_data["ballots"]), set("abcd"))
                        self.assertNotIn("submitted_ballots", round_data)
                    self.assertTrue(set(result["result"]["fallback"]) <= {
                        row["item_id"] for row in result["result"]["items"] if row["label"] == "fallback"
                    })
                    self.assertEqual(call(path_id + "/export"), result)
                    self.assertEqual(call(path)["sessions"][0]["status"], "complete")
                    self.assertEqual(call("/api/voting-sessions/pending")["sessions"], [])
            finally:
                workspace.voting.close()
            self.assertEqual(Workspace(workspace.database, Models(config)).voting.get(created["id"]), result)
            self.assertEqual({model for phase, model, _ in seen if phase == "draft"}, {bot["model_id"] for bot in BOTS})
            self.assertEqual(sum(phase == "draft" for phase, _, _ in seen), 8)
            self.assertEqual({phase for phase, _, _ in seen}, {
                "draft", "quality_review", "abstention_1", "ballot_1", "challenge",
                "report_votes", "reply", "revision", "campaign", "campaign_review",
                "abstention_2", "ballot_2",
            })
            other_phases = [row for row in seen if row[0] != "draft"]
            self.assertEqual(len(other_phases), len(set(other_phases)))
            self.assertFalse(any(has_tools for _, _, has_tools in seen))
