import errno
import fcntl
import os
import pty
import re
import select
import signal
import struct
import sys
import termios
import time

pid, terminal = pty.fork()
if pid == 0:
    os.execv(sys.argv[1], sys.argv[1:])

fcntl.ioctl(terminal, termios.TIOCSWINSZ, struct.pack("HHHH", 45, 144, 0, 0))
transcript = bytearray()


def read_chunk(until):
    remaining = max(0, until - time.monotonic())
    if not select.select([terminal], [], [], remaining)[0]:
        raise TimeoutError("Pi TUI did not produce the expected output")
    try:
        return os.read(terminal, 8192)
    except OSError as error:
        if error.errno != errno.EIO:
            raise
        return b""


def wait_for(marker):
    until = time.monotonic() + 8
    start = len(transcript)
    while marker not in transcript[start:]:
        chunk = read_chunk(until)
        if not chunk:
            raise RuntimeError("Pi exited before " + marker.decode())
        transcript.extend(chunk)
        if b"\x1b[6n" in chunk:
            os.write(terminal, b"\x1b[1;1R")


def enter(text):
    os.write(terminal, b"\x1b[200~" + text + b"\x1b[201~\r")


try:
    wait_for(b"fixture.ts, src")
    enter(b"/reload")
    wait_for(b"Reloaded keybindings, extensions, skills")
    enter(b"/skill:principle-prove-it-works AFTER_NATIVE_RELOAD")
    wait_for(b"FIXTURE_OK")
except Exception:
    plain = re.sub(rb"\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*\x07)", b"", transcript)
    print(repr(plain.decode(errors="replace")[-2000:]), file=sys.stderr)
    raise
finally:
    os.close(terminal)
    try:
        os.kill(pid, signal.SIGHUP)
    except ProcessLookupError:
        pass
    os.waitpid(pid, 0)
