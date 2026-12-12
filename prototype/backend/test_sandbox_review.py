import json
import tempfile
import unittest
from pathlib import Path

from api_fields import ApiError
from models import Models
from sandbox_review import REVIEW_TIMEOUT
from state import Workspace
from test_prototype import test_seed as workspace_seed


class ReviewTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        root = Path(folder.name)
        self.models = Models(root / "models.json", include_demo_models=True)
        for key in ("owner", "one", "two", "alias", "three", "four"):
            self.models.providers[key] = {"id": key, "name": "模型-" + key, "model": "owner" if key == "alias" else key,
                                          "base_url": "https://unit.invalid/v1", "api_key": "secret-token"}
        self.models._complete = self.complete
        self.ws = Workspace(root / "sandbox.db", self.models, seed_data=workspace_seed())
        self.ws.update_bot("planner", {"model_id": "owner"})
        self.calls, self.votes = [], {}

    def complete(self, provider, messages, **kwargs):
        self.calls.append((provider["id"], messages, kwargs))
        vote = self.votes.get(provider["id"], "allow")
        if callable(vote):
            return vote()
        return {"content": json.dumps({"verdict": vote, "reason": "scope" if vote == "deny" else "routine"})}

    def setup_review(self, *ids):
        return self.ws.update_bot("planner", {"sandbox_reviewers": list(ids)})

    def request(self, action, **kwargs):
        return self.ws.execute_agent_tool("planner", {"tool": "sandbox_exec", "arguments": {
            "action": action, **kwargs}})["result"]

    def space(self):
        return next(item for item in self.ws.sandbox_overview()["bots"] if item["id"] == "planner")

    def test_opt_in_and_no_operator_or_cross_bot_model_requests(self):
        self.request("list")
        self.assertEqual(self.calls, [])
        self.setup_review("one")
        self.ws.sandbox_files("planner", {"action": "list"})
        self.ws.sandbox_files("planner", {"action": "create", "path": "other", "content": "ok"})
        self.ws.execute_agent_tool("reviewer", {"tool": "sandbox_exec", "arguments": {"action": "list"}})
        self.assertEqual(self.calls, [])
        self.request("list")
        self.assertEqual(len(self.calls), 1)
        self.setup_review()
        self.request("list")
        self.assertEqual(len(self.calls), 1)

    def test_only_distinct_configured_reviewers_and_owner_can_set_policy(self):
        for value in (None, "one", [[]], ["demo-planner"], ["owner"], ["alias"], ["missing"],
                      ["one", "one"], ["one", "two", "three", "four"]):
            with self.subTest(ids=value), self.assertRaises(ApiError):
                self.ws.update_bot("planner", {"sandbox_reviewers": value})
        self.setup_review("one", "two")
        with self.assertRaises(ApiError):
            self.ws.update_bot("planner", {"model_id": "one"})
        with self.assertRaises(ApiError):
            self.ws.delete_model("one")
        for fn in (self.ws.manager_create_bot, self.ws.manager_update_bot):
            with self.assertRaises(ApiError):
                fn("reviewer", {"name": "测试", "bot_id": "planner", "sandbox_reviewers": []})
        self.assertNotIn("alias", self.space()["eligible"])
        self.assertEqual(self.space()["reviewers"], ["one", "two"])

    def test_minimal_review_prompt_and_hard_rules_apply_before_and_after_allow(self):
        self.setup_review("one", "two")
        for args in ({"action": "shell"}, {"action": "read", "path": "../a"}, {"action": "list", "bot_id": "reviewer"}):
            with self.assertRaises(ApiError):
                self.request(**args)
        self.assertFalse(self.calls)
        secret = "private-file-name"
        revision = self.request("create", path=secret, content="private-body")["revision"]
        self.request("search", query="private-needle")
        key = self.request("delete", path=secret, revision=revision)["request_id"]
        self.assertEqual(len(self.calls), 6)
        for _, messages, options in self.calls:
            self.assertEqual(options, {"timeout": REVIEW_TIMEOUT})
            self.assertEqual([item["role"] for item in messages], ["system", "user"])
            self.assertEqual(json.loads(messages[1]["content"])["scope"], "own_virtual_text")
            for value in [secret, "private-body", "private-needle", revision, "secret-token", "planner", "报表"]:
                self.assertNotIn(value, str(messages))
        detail = self.ws.sandbox_preview(key)
        self.assertEqual([vote["verdict"] for vote in detail["reviews"]], ["allow", "allow"])
        self.assertEqual(detail["before"], "private-body")
        self.assertNotIn("private-body", str(self.space()["reviews"]))
        self.assertEqual(self.space()["reviews"][0]["outcome"], "review")
        self.ws.update_bot("planner", {"sandbox_access": "read"})
        with self.assertRaises(ApiError):
            self.request("delete", path=secret, revision=revision)
        self.assertEqual(len(self.calls), 6)

    def test_deny_wins_and_no_tool_execution_from_a_reviewer(self):
        self.setup_review("one", "two", "three")
        self.votes.update(one="review", two="deny", three="allow")
        with self.assertRaises(ApiError) as denied:
            self.request("create", path="file", content="private")
        self.assertEqual(denied.exception.status, 403)
        space = self.space()
        self.assertEqual(space["count"], 0)
        self.assertEqual(space["reviews"][0]["outcome"], "deny")
        self.assertFalse(self.ws.sandbox_overview()["pending"])
        self.votes["two"] = lambda: {"content": '{"verdict":"allow","reason":"routine"}', "tool_calls": [{"id": "fake"}]}
        self.votes["one"] = "allow"
        result = self.request("create", path="file", content="private")
        self.assertEqual(result["status"], "pending_approval")
        self.assertEqual(self.ws.sandbox_preview(result["request_id"])["reviews"][1]["verdict"], "unavailable")

    def test_invalid_response_or_timeout_blocks_reads_and_holds_writes(self):
        self.setup_review("one")
        def timeout():
            raise TimeoutError("sensitive detail")
        for index, response in enumerate([timeout, lambda: {"content": "allow"},
                lambda: {"content": '{"verdict":"deny","verdict":"allow","reason":"routine"}'},
                lambda: {"content": '{"verdict":"allow","reason":"routine","approved":true}'}]):
            self.votes["one"] = response
            with self.assertRaises(ApiError):
                self.request("list")
            key = self.request("create", path=str(index), content="text")["request_id"]
            detail = self.ws.sandbox_preview(key)
            self.assertEqual(detail["reviews"][0]["verdict"], "unavailable")
            self.assertNotIn("sensitive", str(detail))
            self.assertEqual(self.space()["count"], 0)

    def test_model_or_permission_change_during_review_cannot_authorize_the_request(self):
        self.setup_review("one")
        def revoke():
            self.setup_review()
            self.setup_review("one")
            return {"content": '{"verdict":"allow","reason":"routine"}'}
        self.votes["one"] = revoke
        with self.assertRaises(ApiError):
            self.request("create", path="a", content="text")
        self.assertEqual(self.space()["count"], 0)
        self.votes["one"] = "review"
        key = self.request("create", path="a", content="text")["request_id"]
        digest = self.ws.sandbox_preview(key)["digest"]
        self.setup_review("two")
        with self.assertRaises(ApiError):
            self.ws.sandbox_decide(key, {"approved": True, "digest": digest})
        self.models.providers["two"]["model"] = "other"
        self.assertFalse(self.space()["reviewValid"])
        with self.assertRaises(ApiError):
            self.request("list")
        self.assertEqual(len(self.calls), 2)
        self.setup_review("two")
        self.assertTrue(self.space()["reviewValid"])

    def test_manual_fallback_executes_once_and_preserves_votes(self):
        self.setup_review("one")
        self.votes["one"] = "review"
        key = self.request("create", path="item", content="2")["request_id"]
        self.votes["one"] = "allow"
        self.assertEqual(self.request("create", path="item", content="2")["request_id"], key)
        self.assertEqual(self.space()["count"], 0)
        self.assertEqual(self.space()["reviews"][0]["path"], "item")
        detail = self.ws.sandbox_preview(key)
        self.assertEqual(detail["reviews"][0]["modelId"], "one")
        self.ws.sandbox_decide(key, {"approved": True, "digest": detail["digest"]})
        self.assertEqual(self.space()["count"], 1)
        self.assertEqual(len(self.calls), 1)
        self.ws.delete_bot("planner")
        with self.ws.transaction() as db:
            self.assertIsNone(db.execute("SELECT 1 FROM sandbox_reviews").fetchone())
