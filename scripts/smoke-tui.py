"""Check the real Pi terminal dialogs without sending a model request."""

import fcntl
import errno
import json
import os
from pathlib import Path
import pty
import select
import struct
import subprocess
import tempfile
import termios
import time


PROJECT = Path(__file__).resolve().parents[1]
CLI = PROJECT / "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js"


def wait_for(master, expected):
    output = bytearray()
    deadline = time.monotonic() + 15
    while expected not in output:
        remaining = deadline - time.monotonic()
        if remaining <= 0 or not select.select([master], [], [], remaining)[0]:
            raise RuntimeError(f"Did not see {expected!r} in the Pi terminal: {output[-600:]!r}")
        output.extend(os.read(master, 65536))
    return output


def wait_for_exit(process, master):
    deadline = time.monotonic() + 10
    while process.poll() is None:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise RuntimeError("Pi TUI did not exit after Ctrl+D")
        if select.select([master], [], [], min(remaining, 0.25))[0]:
            try:
                if not os.read(master, 65536):
                    break
            except OSError as error:
                if error.errno != errno.EIO:
                    raise
                break
    assert process.wait(timeout=2) == 0, "Pi TUI did not shut down cleanly"


def smoke():
    with tempfile.TemporaryDirectory(prefix="pstack-tui-") as directory:
        root = Path(directory)
        agent = root / "agent"
        agent.mkdir()
        env = {"HOME": str(root), "PATH": os.environ["PATH"], "PI_OFFLINE": "1", "TERM": "xterm-256color"}
        (agent / "models.json").write_text(json.dumps({"providers": {"fixture": {
            "api": "openai-completions", "baseUrl": "http://127.0.0.1:1/v1", "apiKey": "fixture-only",
            "models": [{"id": "fixture-model", "name": "Fixture", "reasoning": False,
                        "input": ["text"], "contextWindow": 12000, "maxTokens": 512}]
        }}}), encoding="utf-8")
        command = ["node", str(CLI), "--agent-dir", str(agent)]
        subprocess.run(command + ["install", str(PROJECT)], cwd=root, env=env,
                       check=True, capture_output=True, timeout=15)
        master, slave = pty.openpty()
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 40, 100, 0, 0))
        process = subprocess.Popen(command + ["--offline", "--no-approve", "--no-mcp", "--no-session",
            "--model", "fixture/fixture-model", "--tui-mode", "regular", "/pstack-mode on"],
            cwd=root, env=env, stdin=slave, stdout=slave, stderr=slave)
        os.close(slave)
        try:
            wait_for(master, b"Poteto mode is on.")
            os.write(master, b"/setup-pstack\r")
            wait_for(master, b"Pstack reasoning budget")
            os.write(master, b"\r")
            wait_for(master, b"Review pstack roles.")
            os.write(master, b"\x03")
            wait_for(master, b"fixture-model")
            os.write(master, b"/pstack-mode status\r")
            wait_for(master, b"Poteto mode is on.")
            assert not (agent / "pstack/role-settings.json").exists(), "Cancelled setup changed settings"
            os.write(master, b"\x04")
            wait_for_exit(process, master)
        finally:
            if process.poll() is None:
                process.kill()
                process.wait()
            os.close(master)


if __name__ == "__main__":
    smoke()
    print("Pi TUI: command dispatch, mode status, cancelled setup, and shutdown passed.")
