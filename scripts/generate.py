"""Copy the 22 authored playbooks' steps into the native todo table. Pass --check to verify without writing."""

import argparse
import json
import re
import subprocess
from pathlib import Path
from tempfile import TemporaryDirectory

ROOT = Path(__file__).resolve().parents[1]
PLAYBOOKS = ROOT / "src/skills/poteto-mode/playbooks"
OUTPUT = Path("src/lib/playbook-steps.json")


def list_items(text, marker):
    pattern = re.compile(rf"^{marker} ([^\n]+(?:\n(?:[ \t]+[^\n]+|(?=\n[ \t])))*)", re.MULTILINE)
    return [match.group(1).rstrip() for match in pattern.finditer(text)]


def playbook_steps(path):
    text = path.read_text(encoding="utf-8")
    items = list_items(text, r"\d+\.") or list_items(text, "-")
    # Opening a PR has procedural paragraphs instead of list items.
    return items or [part.strip() for part in text.split("\n\n")[2:] if part.strip()]


def stack_steps(full, overrides):
    stack = list(full)
    handoff, stacking = overrides
    route, separator, rebase = stacking.partition("In place of step 2's rebase")
    owner = stack[1]
    owner_end = ", and merges once steps 4 and 5 clear it"
    owner_base = "rebase onto current trunk and report"
    if not separator or owner_end not in owner or owner_base not in owner:
        raise SystemExit("Autopilot-stack overrides no longer match Autopilot-full. Review the playbooks together.")
    stack[1] = owner.replace(owner_end, "").replace(owner_base, "report") + "\n\n" + separator + rebase
    stack[2] = route.rstrip()
    stack[4] = handoff
    return stack


def render(steps):
    biome = ROOT / "node_modules/@biomejs/biome/bin/biome"
    if not biome.is_file():
        raise SystemExit("Biome is unavailable; run npm ci --ignore-scripts first.")
    with TemporaryDirectory(prefix="pstack-playbooks-") as tmp:
        target = Path(tmp) / OUTPUT
        target.parent.mkdir(parents=True)
        target.write_text(json.dumps(steps, indent=2) + "\n", encoding="utf-8")
        subprocess.run(
            ["node", str(biome), "format", "--write", f"--config-path={ROOT / 'biome.json'}",
                "--vcs-enabled=false", str(OUTPUT)],
            cwd=tmp,
            stdout=subprocess.PIPE,
            check=True,
            timeout=30,
        )
        return target.read_bytes()


parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("--check", action="store_true", help="check generated steps without writing")
args = parser.parse_args()
steps = {path.stem: playbook_steps(path) for path in sorted(PLAYBOOKS.glob("*.md"))}
steps["autopilot-stack"] = stack_steps(steps["autopilot-full"], steps["autopilot-stack"])
expected = render(steps)
target = ROOT / OUTPUT
if not target.is_file() or target.read_bytes() != expected:
    if args.check:
        raise SystemExit(f"Stale {OUTPUT.as_posix()}; run `python3 scripts/generate.py`.")
    target.write_bytes(expected)
print(f"{len(steps)} playbooks")
