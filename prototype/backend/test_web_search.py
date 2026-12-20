import json
import os
import socket
import tempfile
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

import web_search
from api_fields import ApiError
from models import ChatTurn, Models
from state import Workspace
from test_prototype import running


class WebSearchTests(unittest.TestCase):
    def test_gateway_and_bot_wiring(self):
        requests = []

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, format, *args):
                pass

            def do_DELETE(self):
                requests.append(("DELETE", self.headers.get("Mcp-Session-Id")))
                self.send_response(204)
                self.end_headers()

            def do_POST(self):
                payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                method = payload["method"]
                requests.append((method, self.headers.get("Authorization"), self.headers.get("Mcp-Session-Id"),
                                 self.headers.get("MCP-Protocol-Version"), payload.get("params", {})))
                if method == "notifications/initialized":
                    self.send_response(202)
                    self.end_headers()
                    return
                if method == "initialize":
                    result = {"protocolVersion": "2025-03-26", "capabilities": {"tools": {}}}
                elif method == "tools/list":
                    result = {"tools": [
                        {"name": "web_search", "inputSchema": {"properties": {"queries": {}}}},
                        {"name": "web_fetch", "inputSchema": {"properties": {"url": {}}}},
                        {"name": "other_tool"},
                    ]}
                else:
                    result = {"content": [{"type": "text", "text": "https://example.com/ 网页正文"}]}
                value = json.dumps({"jsonrpc": "2.0", "id": payload["id"], "result": result})
                self.send_response(200)
                if method == "initialize":
                    self.send_header("Mcp-Session-Id", "fixture-session")
                self.send_header("Content-Type", "text/event-stream" if method == "tools/call" else "application/json")
                self.end_headers()
                reply = f": ping\n\nevent: message\ndata: {value}\n\n" if method == "tools/call" else value
                self.wfile.write(reply.encode())

        original_call = web_search.call
        original_resolve = socket.getaddrinfo

        def resolve(host, *args, **kwargs):
            if host == "example.com":
                return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", 0))]
            return original_resolve(host, *args, **kwargs)

        with (tempfile.TemporaryDirectory() as temp, running(ThreadingHTTPServer(("127.0.0.1", 0), Handler)) as endpoint,
              patch.dict(os.environ, {web_search.KEY_ENV: "test-gateway-secret"}),
              patch.object(web_search, "call", side_effect=lambda n, p, **opts: original_call(n, p, endpoint=endpoint, **opts)),
              patch.object(socket, "getaddrinfo", side_effect=resolve)):
            root = Path(temp)
            models = Models(root / "models.json", include_demo_models=True)
            workspace = Workspace(root / "workspace.db", models)
            bot = workspace.create_bot({"name": "Search", "model_id": models.public()[0]["id"]})
            names = {item["function"]["name"] for item in workspace.tools_for_bot(bot)}
            self.assertTrue(web_search.NAMES <= names)
            for name, args in (("web_search", {"query": "demo"}), ("web_fetch", {"url": "https://example.com/"})):
                payload = {"tool": name, "arguments": args}
                if name == "web_fetch":
                    result = ChatTurn("test-chat").run(workspace.execute_agent_tool, bot["id"], payload)
                else:
                    result = workspace.execute_agent_tool(bot["id"], payload)
                self.assertIn("网页正文", result["result"]["content"])
            with self.assertRaises(ApiError):
                original_call("web_fetch", {"url": "http://127.0.0.1/"}, endpoint=endpoint)
            self.assertFalse(web_search.NAMES & {item["function"]["name"] for item in
                                                 workspace.tools_for_bot({"capabilities": []})})
        self.assertEqual(len(requests), 10)
        self.assertEqual(requests[0][1], "Bearer test-gateway-secret")
        self.assertEqual(requests[2][2:4], ("fixture-session", "2025-03-26"))
        self.assertEqual(requests[3][-1]["arguments"], {"queries": ["demo"]})
        self.assertEqual(requests[8][-1]["arguments"], {"url": "https://example.com/"})
        self.assertEqual(requests[9], ("DELETE", "fixture-session"))

    def test_missing_key(self):
        with patch.dict(os.environ, {web_search.KEY_ENV: ""}):
            with self.assertRaisesRegex(ApiError, "尚未配置"):
                web_search.call("web_search", {"query": "demo"})
