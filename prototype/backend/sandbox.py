import os
import shutil
import signal
import subprocess
import tempfile
import threading
import time
from pathlib import Path


DEFAULT_TIMEOUT_MS = 60_000
MAX_TIMEOUT_MS = 600_000
DEFAULT_OUTPUT_LIMIT = 64 * 1024
MAX_OUTPUT_LIMIT = 256 * 1024
MAX_COMMAND_CHARS = 4_000
RUN_RETENTION_SECONDS = 24 * 60 * 60


class SandboxError(ValueError):
    def __init__(self, message: str, status: int = 400):
        super().__init__(message)
        self.status = status


def _powershell() -> Path:
    found = shutil.which("pwsh")
    if found:
        return Path(found)
    if os.name == "nt":
        candidates = [
            Path(os.environ.get("PROGRAMFILES", "C:/Program Files")) / "PowerShell/7/pwsh.exe",
            Path(os.environ.get("PROGRAMFILES", "C:/Program Files")) / "PowerShell/7-preview/pwsh.exe",
            Path(os.environ.get("USERPROFILE", "")) / ".cache/codex-runtimes/codex-primary-runtime/dependencies/native/powershell/pwsh.exe",
            Path(os.environ.get("SystemRoot", "C:/Windows")) / "System32/WindowsPowerShell/v1.0/powershell.exe",
        ]
        for candidate in candidates:
            if candidate.is_file():
                return candidate
    raise SandboxError("服务端未找到可用的 PowerShell 7", 503)


def _shell_command(shell: Path, command: str) -> list[str]:
    if shell.name.lower() in {"powershell.exe", "powershell"} and "&&" in command:
        raise SandboxError("该命令需要 PowerShell 7；当前服务端只有 Windows PowerShell 5.1", 503)
    script = "\n".join([
        "[Console]::OutputEncoding = $OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
        "if (Get-Variable PSStyle -ErrorAction SilentlyContinue) { $PSStyle.OutputRendering = 'PlainText' }",
        "Remove-Item Alias:pwd -ErrorAction SilentlyContinue",
        "function global:pwd { $PWD.Path }",
        command,
    ])
    return [str(shell), "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script]


def _minimal_environment(cwd: Path) -> dict[str, str]:
    allowed = ("PATH", "SystemRoot", "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "TEMP", "TMP", "USERPROFILE", "HOME")
    environment = {key: os.environ[key] for key in allowed if key in os.environ}
    environment["PWD"] = str(cwd)
    environment["POWERSHELL_TELEMETRY_OPTOUT"] = "1"
    environment["POWERSHELL_UPDATECHECK"] = "Off"
    return environment


class SandboxExecutor:
    """Runs one command in a fresh directory with bounded time and captured output.

    This is a process boundary and a working-directory boundary, not an OS-level filesystem sandbox:
    commands can still address other paths with their own privileges. The web gateway authentication
    and Bot approval rules remain the access boundary.
    """

    def __init__(self, root: Path, *, shell: Path | None = None):
        self.root = Path(root).resolve()
        self.runs = self.root / "runs"
        self.runs.mkdir(parents=True, exist_ok=True)
        self.shell = Path(shell).resolve() if shell else _powershell()

    def execute(self, payload: dict) -> dict:
        command = payload.get("command")
        if not isinstance(command, str) or not command.strip():
            raise SandboxError("command 必须是有效文字")
        command = command.strip()
        if len(command) > MAX_COMMAND_CHARS:
            raise SandboxError(f"command 最多 {MAX_COMMAND_CHARS} 个字符")

        timeout_ms = payload.get("timeout_ms", DEFAULT_TIMEOUT_MS)
        if isinstance(timeout_ms, bool) or not isinstance(timeout_ms, int) or not 100 <= timeout_ms <= MAX_TIMEOUT_MS:
            raise SandboxError(f"timeout_ms 必须是 100 到 {MAX_TIMEOUT_MS} 毫秒之间的整数（最长 10 分钟）")

        output_limit = payload.get("output_limit_bytes", DEFAULT_OUTPUT_LIMIT)
        if isinstance(output_limit, bool) or not isinstance(output_limit, int) or not 1 <= output_limit <= MAX_OUTPUT_LIMIT:
            raise SandboxError(f"output_limit_bytes 必须是 1 到 {MAX_OUTPUT_LIMIT} 之间的整数")

        self._cleanup_old_runs()
        run_dir = Path(tempfile.mkdtemp(prefix=time.strftime("%Y%m%d-%H%M%S-"), dir=self.runs))
        argv = _shell_command(self.shell, command)
        creationflags = 0
        if os.name == "nt":
            creationflags = subprocess.CREATE_NEW_PROCESS_GROUP | subprocess.CREATE_NO_WINDOW
        started = time.monotonic()
        try:
            process = subprocess.Popen(
                argv,
                cwd=run_dir,
                env=_minimal_environment(run_dir),
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                creationflags=creationflags,
                start_new_session=os.name != "nt",
            )
        except OSError as error:
            raise SandboxError("无法启动服务端沙盒", 503) from error

        captured: dict[str, object] = {}
        readers = [
            threading.Thread(target=self._drain, args=(process.stdout, output_limit, captured, "stdout"), daemon=True),
            threading.Thread(target=self._drain, args=(process.stderr, output_limit, captured, "stderr"), daemon=True),
        ]
        for reader in readers:
            reader.start()

        timed_out = False
        try:
            exit_code = process.wait(timeout=timeout_ms / 1000)
        except subprocess.TimeoutExpired:
            timed_out = True
            self._terminate(process)
            exit_code = process.wait(timeout=2)
        for reader in readers:
            reader.join(timeout=2)

        duration_ms = round((time.monotonic() - started) * 1000)
        stdout = bytes(captured.get("stdout", b"")).decode("utf-8", "replace")
        stderr = bytes(captured.get("stderr", b"")).decode("utf-8", "replace")
        return {
            "ok": not timed_out and exit_code == 0,
            "sandbox_id": run_dir.name,
            "cwd": str(run_dir),
            "command": command,
            "exit_code": exit_code,
            "stdout": stdout,
            "stderr": stderr,
            "timed_out": timed_out,
            "truncated": bool(captured.get("stdout_truncated") or captured.get("stderr_truncated")),
            "timeout_ms": timeout_ms,
            "output_limit_bytes": output_limit,
            "duration_ms": duration_ms,
        }

    @staticmethod
    def _drain(stream, limit: int, captured: dict, key: str) -> None:
        data = bytearray()
        truncated = False
        try:
            while True:
                chunk = stream.read(4096)
                if not chunk:
                    break
                remaining = limit - len(data)
                if remaining > 0:
                    data.extend(chunk[:remaining])
                if len(chunk) > max(remaining, 0):
                    truncated = True
        finally:
            stream.close()
            captured[key] = bytes(data)
            captured[f"{key}_truncated"] = truncated

    @staticmethod
    def _terminate(process: subprocess.Popen) -> None:
        try:
            if os.name == "nt":
                subprocess.run(
                    ["taskkill", "/PID", str(process.pid), "/T", "/F"],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    creationflags=subprocess.CREATE_NO_WINDOW,
                    timeout=3,
                )
            else:
                os.killpg(process.pid, signal.SIGKILL)
        except (OSError, subprocess.SubprocessError):
            process.kill()

    def _cleanup_old_runs(self) -> None:
        cutoff = time.time() - RUN_RETENTION_SECONDS
        for child in self.runs.iterdir():
            try:
                if child.is_dir() and child.stat().st_mtime < cutoff:
                    shutil.rmtree(child, ignore_errors=True)
            except OSError:
                continue
