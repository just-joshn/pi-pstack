import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { adaptPiDocs } from "./pi-docs.mjs";

const COMMIT = "c6a1d764ee9eb0308ee099e17c04e566c76128b9";
const SHA256 = "c652dc57682658e701930646d270b9979e30b0e0af619a39d79f4cfdd0e1f52d";
const ARCHIVE_URL = `https://codeload.github.com/cursor/plugins/tar.gz/${COMMIT}`;
const PI_TREE = fileURLToPath(new URL("../harness/pstack/pi", import.meta.url));
const SHARED_PATHS = ["LICENSE", "README.md", "agents", "docs/guide", "skills"];
const PI_GUIDE = "docs/harness/pi.md";
const CLAUDE_GUIDE = "docs/harness/claude-code.md";
const CLAUDE_NOTICE = `In Claude Code, read [the Claude Code adapter](../../${CLAUDE_GUIDE}) once per session before you follow this skill. It maps the Cursor names in pstack skills to Claude Code.`;
const PI_NOTICE = `In Pi, read [the Pi adapter](../../${PI_GUIDE}) once per session before you follow this skill. The Pi adapter overrides Cursor-specific tools, paths, and instructions.`;
const USAGE = `Usage: node scripts/generate-pstack-harness-trees.mjs --archive <plugins.tar.gz> [--out <directory>] [--check]

curl --fail --location '${ARCHIVE_URL}' --output plugins.tar.gz
SHA-256: ${SHA256}

The default output is harness/pstack/pi/. The generator leaves ${PI_GUIDE} alone and refuses unknown entries.`;

const PI_INSTALL = `## install

Use Pi 1.10.0 with Node 22.19.0 or newer. From the root of the Pi adaptor repository, run:

\`\`\`sh
pi install "$PWD"
pi list
\`\`\`

To install from a local npm tarball, extract it and install the package directory:

\`\`\`sh
mkdir -p "$HOME/.local/share/pstack-pi-adaptor"
tar -xzf justjoshn-pstack-pi-adaptor-2.0.0.tgz -C "$HOME/.local/share/pstack-pi-adaptor"
pi install "$HOME/.local/share/pstack-pi-adaptor/package"
\`\`\`

Run \`/skill:setup-pstack\` for model setup and \`/skill:poteto-mode\` to start a workflow. If Pi is already open, run \`/reload\`. The [Pi adaptor guide](./${PI_GUIDE}) maps Cursor terms you may see inside the skills.

See [VERIFICATION.md](../../../VERIFICATION.md) for package checks and regeneration.

`;

function readArchive(path) {
	const metadata = lstatSync(path);
	if (!metadata.isFile() || metadata.size > 32 * 1024 * 1024) {
		throw new Error("Expected a regular source archive of at most 32 MiB.");
	}
	const bytes = readFileSync(path);
	const digest = createHash("sha256").update(bytes).digest("hex");
	if (digest !== SHA256) throw new Error(`Source archive SHA-256 mismatch: ${digest}`);
	return bytes;
}

function executable(metadata) {
	return (metadata.mode & 0o111) !== 0;
}

function readCanonicalFiles(pstack) {
	const files = new Map();
	function visit(path) {
		const disk = join(pstack, path);
		const metadata = lstatSync(disk);
		if (metadata.isDirectory()) {
			for (const name of readdirSync(disk).sort()) visit(`${path}/${name}`);
		} else if (metadata.isFile()) {
			files.set(path, { bytes: readFileSync(disk), executable: executable(metadata) });
		} else {
			throw new Error(`Unexpected source file type: ${path}`);
		}
	}
	for (const path of SHARED_PATHS) visit(path);
	return files;
}

function directoriesOf(files) {
	const directories = new Set([""]);
	for (const path of [...files.keys(), PI_GUIDE]) {
		for (let parent = posix.dirname(path); parent !== "."; parent = posix.dirname(parent)) directories.add(parent);
	}
	return directories;
}

function render(pstack, claudeSkills) {
	const files = readCanonicalFiles(pstack);
	const directories = directoriesOf(files);
	const skills = new Set(
		[...files.keys()].flatMap((path) => path.match(/^skills\/([^/]+)\/SKILL\.md$/)?.slice(1) ?? []),
	);
	for (const [path, entry] of files) {
		if (!path.endsWith(".md")) continue;
		const canonical = entry.bytes.toString("utf8");
		let body = canonical;
		if (path === "README.md") body = body.replace(/^## install\n[\s\S]*?(?=^## get started\n)/m, PI_INSTALL);
		if (path === "README.md" || path.startsWith("docs/guide/")) body = adaptPiDocs(path, body, skills);
		if (/^skills\/[^/]+\/SKILL\.md$/.test(path)) {
			const claude = readFileSync(join(claudeSkills, path.slice("skills/".length)), "utf8");
			const heading = /^(# .*)\n/m;
			if (claude.includes(`\n${CLAUDE_NOTICE}\n`)) {
				const h1 = body.match(heading)?.[1];
				if (!h1 || !claude.includes(`\n${h1}\n\n${CLAUDE_NOTICE}\n`)) {
					throw new Error(`Upstream adapter notice does not follow the canonical H1: ${path}`);
				}
				body = body.replace(heading, `$1\n\n${PI_NOTICE}\n`);
			}
		}
		body = body.replace(/(\]\(<?)([^)\s>]+)(>?)(?=[)\s])/g, (link, open, href, close) => {
			const suffixIndex = href.search(/[?#]|$/);
			const relative = href.slice(0, suffixIndex);
			if (!relative || /^(?:[a-z][a-z0-9+.-]*:|\/)/i.test(relative)) return link;
			const target = posix.join(posix.dirname(path), relative).replace(/\/$/, "");
			if (target === ".." || target.startsWith("../") || files.has(target) || directories.has(target)) return link;
			const omitted = lstatSync(join(pstack, target), { throwIfNoEntry: false });
			if (!omitted) return link;
			const kind = omitted.isDirectory() ? "tree" : "blob";
			return `${open}https://github.com/cursor/plugins/${kind}/${COMMIT}/pstack/${target}${href.slice(suffixIndex)}${close}`;
		});
		if (body !== canonical) entry.bytes = Buffer.from(body);
	}
	return files;
}

function generateExpected(archive) {
	const source = mkdtempSync(join(tmpdir(), "pstack-source-"));
	try {
		const pstack = `plugins-${COMMIT}/pstack`;
		const claudeSkills = `plugins-${COMMIT}/harness/pstack/claude-code/skills`;
		execFileSync("/usr/bin/tar", ["-xzpf", "-", "-C", source, "--", pstack, claudeSkills], {
			env: { PATH: "/usr/bin:/bin" },
			input: archive,
			timeout: 60_000,
		});
		return render(join(source, pstack), join(source, claudeSkills));
	} finally {
		rmSync(source, { recursive: true, force: true });
	}
}

function compare(out, expected) {
	const drift = new Map([...expected.keys()].map((path) => [path, "missing"]));
	const unknown = [];
	const directories = directoriesOf(expected);
	function visit(path) {
		const disk = join(out, path);
		const metadata = lstatSync(disk);
		if (path === PI_GUIDE && metadata.isFile()) return;
		if (metadata.isDirectory() && directories.has(path)) {
			for (const name of readdirSync(disk).sort()) visit(path ? `${path}/${name}` : name);
		} else if (metadata.isFile() && expected.has(path)) {
			const entry = expected.get(path);
			if (
				entry.executable === executable(metadata) &&
				entry.bytes.length === metadata.size &&
				entry.bytes.equals(readFileSync(disk))
			) {
				drift.delete(path);
			} else {
				drift.set(path, "bytes or executable bit changed");
			}
		} else {
			unknown.push(`${JSON.stringify(path || out)}: unexpected entry or file type`);
		}
	}
	if (lstatSync(out, { throwIfNoEntry: false })) visit("");
	return { drift, unknown };
}

function writePending(out, expected, drift) {
	mkdirSync(dirname(out), { recursive: true });
	const staging = mkdtempSync(join(dirname(out), ".pstack-generate-"));
	try {
		const temp = join(staging, "file");
		for (const path of drift.keys()) {
			const entry = expected.get(path);
			const destination = join(out, path);
			mkdirSync(dirname(destination), { recursive: true });
			writeFileSync(temp, entry.bytes, { flag: "wx" });
			chmodSync(temp, entry.executable ? 0o755 : 0o644);
			renameSync(temp, destination);
		}
	} finally {
		rmSync(staging, { recursive: true, force: true });
	}
}

function main() {
	const { values } = parseArgs({
		options: {
			archive: { type: "string" },
			out: { type: "string" },
			check: { type: "boolean" },
			help: { type: "boolean" },
		},
	});
	if (values.help) {
		console.log(USAGE);
		return;
	}
	if (!values.archive || values.out === "") throw new Error(USAGE);
	const out = values.out ? resolve(values.out) : PI_TREE;
	const expected = generateExpected(readArchive(values.archive));
	const { drift, unknown } = compare(out, expected);
	if (unknown.length || (values.check && drift.size)) {
		const diagnostics = [...unknown, ...Array.from(drift, ([path, reason]) => `${path}: ${reason}`)];
		const summary = `Pi tree is out of date (${diagnostics.length} entries).`;
		throw new Error([summary, ...diagnostics.slice(0, 20)].join("\n"));
	}
	if (drift.size) writePending(out, expected, drift);
	console.log(`Pi tree ${values.check ? "verified" : "generated"} (${expected.size} files).`);
}

try {
	main();
} catch (error) {
	console.error(error.message);
	process.exitCode = 1;
}
