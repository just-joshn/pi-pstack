import hashlib
import io
import os
import platform
from pathlib import Path
import sys
import tarfile
import urllib.request
import zipfile

VERSION = "15.1.0"
ASSETS = {
    ("linux", "x86_64"): ("x86_64-unknown-linux-musl", "tar.gz", "1c9297be4a084eea7ecaedf93eb03d058d6faae29bbc57ecdaf5063921491599"),
    ("darwin", "arm64"): ("aarch64-apple-darwin", "tar.gz", "378e973289176ca0c6054054ee7f631a065874a352bf43f0fa60ef079b6ba715"),
    ("darwin", "x86_64"): ("x86_64-apple-darwin", "tar.gz", "64811cb24e77cac3057d6c40b63ac9becf9082eedd54ca411b475b755d334882"),
    ("win32", "amd64"): ("x86_64-pc-windows-msvc", "zip", "124510b94b6baa3380d051fdf4650eaa80a302c876d611e9dba0b2e18d87493a"),
}

target, suffix, digest = ASSETS[sys.platform, platform.machine().lower()]
directory = f"ripgrep-{VERSION}-{target}"
url = f"https://github.com/BurntSushi/ripgrep/releases/download/{VERSION}/{directory}.{suffix}"
with urllib.request.urlopen(url, timeout=30) as response:
    archive = response.read(8 * 1024 * 1024 + 1)
if hashlib.sha256(archive).hexdigest() != digest:
    raise SystemExit(f"Unexpected SHA-256 for {url}")

name = "rg.exe" if suffix == "zip" else "rg"
member = f"{directory}/{name}"
if suffix == "zip":
    with zipfile.ZipFile(io.BytesIO(archive)) as files:
        binary = files.read(member)
else:
    with tarfile.open(fileobj=io.BytesIO(archive), mode="r:gz") as files:
        with files.extractfile(member) as executable:
            binary = executable.read()

output = Path(os.environ["RUNNER_TEMP"]) / directory
output.mkdir()
executable = output / name
executable.write_bytes(binary)
executable.chmod(0o755)
with Path(os.environ["GITHUB_PATH"]).open("a", encoding="utf-8") as path:
    path.write(f"{output}\n")
