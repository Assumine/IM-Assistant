import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from sandbox import SandboxExecutor, SandboxError


class SandboxExecutorTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.executor = SandboxExecutor(Path(self.temp.name))

    def tearDown(self):
        self.temp.cleanup()

    def test_runs_in_fresh_working_directory(self):
        first = self.executor.execute({"command": "echo sandbox-ok && pwd"})
        second = self.executor.execute({"command": "pwd", "timeout_ms": 60000})
        self.assertTrue(first["ok"], first["stderr"])
        self.assertEqual(first["stdout"].splitlines()[0], "sandbox-ok")
        self.assertTrue(Path(first["cwd"]).is_relative_to(self.executor.runs))
        self.assertNotEqual(first["cwd"], second["cwd"])

    def test_timeout_and_output_limit_are_enforced(self):
        timed = self.executor.execute({"command": "Start-Sleep -Seconds 3", "timeout_ms": 200})
        limited = self.executor.execute({
            "command": "1..20000 | ForEach-Object { 'line' }",
            "timeout_ms": 5000,
            "output_limit_bytes": 1024,
        })
        self.assertTrue(timed["timed_out"])
        self.assertFalse(timed["ok"])
        self.assertTrue(limited["truncated"])
        self.assertEqual(len(limited["stdout"].encode("utf-8")), 1024)

    def test_inherited_secret_environment_is_not_visible(self):
        with patch.dict(os.environ, {"MODEL_API_KEY": "must-not-leak"}, clear=False):
            result = self.executor.execute({
                "command": "if ($env:MODEL_API_KEY) { 'leaked' } else { 'clean' }",
                "timeout_ms": 5000,
            })
        self.assertEqual(result["stdout"].strip(), "clean")

    def test_default_and_maximum_timeout(self):
        result = self.executor.execute({"command": "echo timeout-ok"})
        self.assertEqual(result["timeout_ms"], 60_000)
        maximum = self.executor.execute({"command": "echo maximum-ok", "timeout_ms": 600_000})
        self.assertEqual(maximum["timeout_ms"], 600_000)

    def test_rejects_invalid_limits(self):
        with self.assertRaises(SandboxError):
            self.executor.execute({"command": "echo ok", "timeout_ms": 1})
        with self.assertRaises(SandboxError):
            self.executor.execute({"command": "echo ok", "timeout_ms": 600_001})
        with self.assertRaises(SandboxError):
            self.executor.execute({"command": "", "timeout_ms": 1000})


if __name__ == "__main__":
    unittest.main()
