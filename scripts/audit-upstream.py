"""Compare shipped files with an extracted archive of the pinned cursor/plugins revision."""

import argparse
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SHIPPED = ROOT / "src"
REVISIONS = json.loads((SHIPPED / "upstream/revisions.json").read_text())


def files_in(root, scopes):
    return sorted(
        path.relative_to(root)
        for scope in scopes
        for path in (root / scope).rglob("*")
        if path.is_file()
    )


def compare(label, upstream, paths, details):
    counts = {status: 0 for status in ("identical", "different", "missing")}
    for relative in paths:
        port = SHIPPED / relative
        if not port.is_file():
            status = "missing"
        elif port.read_bytes() == (upstream / relative).read_bytes():
            status = "identical"
        else:
            status = "different"
        counts[status] += 1
        if details and status != "identical":
            print(f"{label}\t{status}\t{relative.as_posix()}")
    print(label + ": " + ", ".join(f"{value} {key}" for key, value in counts.items()))
    return counts


def check_version(root, component):
    pin = REVISIONS[component]
    path = root / pin["path"]
    version = json.loads((path / ".cursor-plugin/plugin.json").read_text())["version"]
    if version != pin["version"]:
        raise SystemExit(f'{component}: expected {pin["version"]}, found {version}')
    return path


def check_public_resources(upstream):
    def public_resources(root):
        return {
            path.relative_to(root)
            for pattern in ('skills/*/SKILL.md', 'skills/poteto-mode/playbooks/*.md', 'agents/*.md')
            for path in root.glob(pattern)
            if path.is_file()
        }

    expected = set().union(*(public_resources(root) for root in upstream))
    actual = public_resources(SHIPPED)
    if expected != actual:
        differences = [f'{status}: {path.as_posix()}'
                       for status, paths in [('missing', expected - actual), ('unexpected', actual - expected)]
                       for path in sorted(paths)]
        raise SystemExit('Public resources differ from the pinned corpus:\n' + '\n'.join(differences))
    print(f'Pinned public resources: {len(actual)} files, no additions or omissions')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive_root", type=Path)
    parser.add_argument("--details", action="store_true", help="print every differing or missing path")
    args = parser.parse_args()
    pstack = check_version(args.archive_root, "pstack")
    kit = check_version(args.archive_root, "teamKit")
    check_public_resources((pstack, kit))
    paths = files_in(pstack, ("skills", "agents", "automations", "docs"))
    principles = [path for path in paths if path.parts[1].startswith("principle-") and path.name == "SKILL.md"]
    playbooks = [path for path in paths if path.parent.as_posix() == "skills/poteto-mode/playbooks"]
    compare("pstack resources", pstack, paths, args.details)
    compare("Team Kit resources", kit, files_in(kit, ("skills", "agents")), args.details)
    principle_counts = compare("principle skills", pstack, principles, args.details)
    playbook_counts = compare("playbooks", pstack, playbooks, args.details)
    if principle_counts["identical"] != 24 or len(principles) != 24:
        raise SystemExit("The 24 principle skills must match the pinned source byte for byte")
    if len(playbooks) != 22 or playbook_counts["missing"]:
        raise SystemExit("All 22 playbooks must be shipped")


if __name__ == "__main__":
    main()
