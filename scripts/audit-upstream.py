"""Compare shipped files with supplied sources or pinned Git objects."""

import argparse
import json
import subprocess
import tarfile
import tempfile
from pathlib import Path

SHIPPED = Path(__file__).resolve().parents[1]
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
            for pattern in ("skills/*/SKILL.md", "skills/poteto-mode/playbooks/*.md", "agents/*.md")
            for path in root.glob(pattern)
            if path.is_file()
        }

    expected = set().union(*(public_resources(root) for root in upstream))
    actual = public_resources(SHIPPED)
    if expected != actual:
        differences = [f"{status}: {path.as_posix()}"
                       for status, paths in [("missing", expected - actual), ("unexpected", actual - expected)]
                       for path in sorted(paths)]
        raise SystemExit("Public resources differ from the pinned corpus:\n" + "\n".join(differences))
    print(f"Public resources: {len(actual)} files, no additions or omissions")


def extract_pin(repo, destination, component):
    pin = REVISIONS[component]
    revision, scope = pin["revision"], pin["path"]
    with tempfile.TemporaryFile() as output:
        result = subprocess.run(
            ["git", "--no-replace-objects", "-C", str(repo), "archive", "--format=tar", revision, "--", scope],
            stdout=output,
            check=False,
        )
        if result.returncode:
            raise SystemExit(f"{component}: cannot read pinned Git objects at {revision}")
        output.seek(0)
        with tarfile.open(fileobj=output, mode="r:") as archive:
            archive.extractall(destination, filter="data")
    print(f"{component}: read Git objects at {revision}")


def audit(root, details):
    pstack = check_version(root, "pstack")
    kit = check_version(root, "teamKit")
    check_public_resources((pstack, kit))
    paths = files_in(pstack, ("skills", "agents", "automations", "docs"))
    principles = [path for path in paths if path.parts[1].startswith("principle-") and path.name == "SKILL.md"]
    playbooks = [path for path in paths if path.parent.as_posix() == "skills/poteto-mode/playbooks"]
    compare("pstack resources", pstack, paths, details)
    compare("Team Kit resources", kit, files_in(kit, ("skills", "agents")), details)
    principle_counts = compare("principle skills", pstack, principles, details)
    playbook_counts = compare("playbooks", pstack, playbooks, details)
    if principle_counts["identical"] != 24 or len(principles) != 24:
        raise SystemExit("The 24 principle skills must match the supplied source byte for byte")
    if len(playbooks) != 22 or playbook_counts["missing"]:
        raise SystemExit("All 22 playbooks must be shipped")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive_root", type=Path, nargs="?", help="compare an extracted archive without verifying its origin")
    parser.add_argument("--git-repo", type=Path, help="read the exact pins from a local Git repository (Python 3.12+)")
    parser.add_argument("--details", action="store_true", help="print every differing or missing path")
    args = parser.parse_args()
    if (args.archive_root is None) == (args.git_repo is None):
        parser.error("supply either archive_root or --git-repo")
    if args.git_repo is None:
        print("Comparing the supplied archive. Its revision is not verified.")
        audit(args.archive_root, args.details)
    else:
        with tempfile.TemporaryDirectory(prefix="pstack-upstream-") as directory:
            for component in ("pstack", "teamKit"):
                extract_pin(args.git_repo, directory, component)
            audit(Path(directory), args.details)


if __name__ == "__main__":
    main()
