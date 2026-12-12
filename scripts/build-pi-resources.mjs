import { execFileSync } from "node:child_process";
import {
	chmodSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import upstreamManifest from "../upstream/manifest.json" with { type: "json" };

const PIN = upstreamManifest.revision;
const SOURCE = `${upstreamManifest.tree}/`;
const UPSTREAM = upstreamManifest.repository;
const OUT = fileURLToPath(new URL("../bundle", import.meta.url));
const ADAPTER = "docs/harness/pi.md";
const OMIT = new Set(["plugin.json", ".claude-plugin/plugin.json", "docs/harness/claude-code.md"]);
const SKILL = /^skills\/([a-z0-9-]+)\/SKILL\.md$/;
const ADAPTER_LINE =
	"In Pi, read [the Pi adapter](../../docs/harness/pi.md) once per session before you follow this skill. " +
	"It overrides Cursor-specific tools, models, paths, and instructions.";
const ROLE_FILE = "`<agentDir>/pstack-models.md`";
const EXPLICIT_SKILLS =
	"Type `/skill:name` to invoke a skill explicitly, including one with `disable-model-invocation: true`. " +
	"If Pi hides skill commands from the menu, you can still type the command. For an agent-routed skill, read its bundled `SKILL.md` directly.";

function setup(text) {
	return text
		.replace(
			/^Write `.*?`, an always-applied rule.*$/m,
			`Configure the model and reasoning budget for each pstack role. Pi displays ${ROLE_FILE} to parent sessions; use the adapter to find the active agent directory and the file format.`,
		)
		.replace(
			/^Enumerate the model slugs.*$/m,
			"Use `pstack_models` to discover the available models. Match a default only when the catalog or trusted model information identifies it. A selector is the exact `provider/id`, with thinking supplied separately to `pstack_delegate`. Do not infer a model's vendor from its provider, or invent a selector. `inherit-parent` and `auto` are always valid aliases.",
		)
		.replace(
			/^The default role-to-model mapping[\s\S]*?(?=### 3\.)/m,
			`Read ${ROLE_FILE} if it exists. Use its budget and role values as the current choices. Otherwise start from the upstream default targets in step 5. Keep verified choices, role list order, and aliases on reruns. List retired roles you will drop. If an old rule says \`unlimited\`, propose \`large\`. A missing \`# defaults: 3\` marker means an older setup; surface unverified or changed entries instead of silently remapping them.\n\n`,
		)
		.replace("Prefer AskQuestion over free text.", "Use the interaction the Pi adapter provides.")
		.replace(
			/^\*\*\(b\) Apply it\.\*\*.*$/m,
			"**(b) Apply it.** Keep any role whose family, model list, or alias the user chose. For each seat, `large` keeps its default thinking level, `medium` lowers it one step, and `small` lowers it two, on `xhigh` > `high` > `medium` > `low`. Floor the target at `low`. The Gemini 4 Neon panel seat starts at `xhigh`, not the other panel seats' `high`. Resolve a verified selector and supported thinking at or below the seat target. If you cannot verify the model or thinking, mark the seat as needing a choice. Never silently fall back to another model or to the parent. Leave `inherit-parent` and `auto` unchanged.",
		)
		.replace(
			/^\*\*\(c\) Show the roles and confirm\.\*\*.*$/m,
			"**(c) Show the roles and confirm.** Show each proposed role, including selector and thinking for each seat, and every unresolved or dropped entry. Offer verified choices and the two parent-model aliases. Ask the user to accept the table or change roles before writing it. Arena runners and interrogate reviewers use one worker per list entry, including aliases. The ordered `arena cross-judge pool` supplies at most one judge with a verified underlying vendor different from the parent. The aliases are never cross-judges. `swarm workers` is the default for each worker unless the task assigns models per arm.",
		)
		.replace(
			/^Every real slug written.*$/m,
			"Check every real selector and thinking value against verified availability. No role runs above `xhigh`. An unresolved entry needs a confirmed choice, including explicit `auto` or `inherit-parent` if the user wants to inherit. If confirmation is unavailable, do not write the file.",
		)
		.replace(
			/^Write `.*?` with `alwaysApply: true`.*\n\n```\n---\n[\s\S]*?^# budget: large \(xhigh\)$/m,
			`Write ${ROLE_FILE} only after confirmation. Use plain Markdown, no frontmatter, with \`# defaults: 3\`, a \`# budget: <label> (<reasoning>)\` line, and one line per role in the Pi adapter's format. Replace only this file. The following are the upstream model targets for \`large\`, not Pi selectors or literal file contents. Resolve them before writing.\n\n\`\`\`text`,
		)
		.replace(
			"Tell the user the rule was written and that it applies to new sessions. Re-running this skill updates it.",
			`Tell the user ${ROLE_FILE} was written and Pi displays it to new parent sessions. Re-running this skill updates it.`,
		);
}

function adapt(path, text) {
	switch (path) {
		case "README.md":
			return text
				.replace(/(?<! ) $/gm, "")
				.replace(
					/(?<=^## install\n\n)[\s\S]*?(?=^## get started)/m,
					`This is the upstream pstack README, adapted for the Pi package. Follow the [Pi adapter](./${ADAPTER}) and [setup guide](./docs/guide/01-setup.md).\n\n${EXPLICIT_SKILLS}\n\n`,
				)
				.replace(
					/^pick `\/poteto-mode` from the .*$/m,
					"Type `/skill:poteto-mode` before your task to attach the skill.",
				)
				.replace(/^to keep \[`\/poteto-mode`\].*$/m, "For a fresh task in Pi, type `/skill:poteto-mode` again.")
				.replace(/`subagent_type: "(poteto-agent|comment-sicko)"`/g, "`$1`")
				.replace("substituting `generalPurpose` skips that read", "using a generic delegate skips that read")
				.replace(
					"a small always-applied rule mapping each role (code, judgment, the review panels) to a model. every skill reads it and falls back to sensible defaults when the rule is absent, so you override only what you want.",
					`a small rule at ${ROLE_FILE} mapping each role to a verified selector and thinking level or a parent-model alias.`,
				)
				.replace(
					/^when a default changes, a rule written before the change.*$/m,
					"rerun `/setup-pstack` to change the budget or review role choices. unavailable defaults need an explicit choice.",
				);
		case "docs/guide/01-setup.md":
			return text
				.replace(
					/(?<=^## Install the plugin\n\n)[\s\S]*?(?=^## Pick your models)/m,
					`Install the Pi package and start Pi in your project. The [Pi adapter](../harness/pi.md) covers the differences from upstream.\n\n${EXPLICIT_SKILLS}\n\n`,
				)
				.replace(
					"`~/.cursor/rules/pstack-models.mdc`, a small rule every pstack skill reads",
					`${ROLE_FILE}, which Pi displays to parent sessions`,
				)
				.replace(
					/^You only override what you care about\..*$/m,
					"Setup keeps verified role choices on reruns. An unavailable default needs a verified replacement or an explicit parent-model alias.",
				)
				.replace(
					/^You might be wondering what happens if you use Auto\..*$/m,
					"`inherit-parent` and `auto` both run on the parent chat model. For a panel role, one worker runs per entry. `swarm workers` sets the default model for each `/swarm` worker unless the race assigns models per arm.",
				)
				.replace(
					/^From here you can type normal follow-ups\..*$/m,
					"From here you can type normal follow-ups. For a fresh task, type `/skill:poteto-mode` again.",
				);
		case "docs/guide/02-poteto-mode.md":
			return text.replace(
				"and a Custom Mode keeps `/poteto-mode` in context on every turn",
				"and you can invoke `/poteto-mode` again for a fresh task",
			);
		case "docs/guide/09-make-it-yours.md":
			return text.replace("through Cursor's built-in `create-skill` flow", "with Pi's skill format");
		case "agents/poteto-agent.md":
			return text
				.replace(/^model: .*\n/m, "")
				.replace("every Task spawn", "every delegation")
				.replace("Substituting `generalPurpose` skips that read", "Using a generic delegate skips that read")
				.replace(
					/With no path, before any other work, search .*?stop and tell your parent\./,
					"If the parent did not give a path, read `../skills/poteto-mode/SKILL.md` relative to this agent definition. If you cannot locate it, stop and tell your parent.",
				);
		case "skills/setup-pstack/SKILL.md":
			return setup(text);
		case "skills/poteto-mode/SKILL.md":
			return text
				.replace(
					/^\*\*Use `subagent_type: "poteto-agent"`.*$/m,
					"**Delegate with `pstack_delegate`.** Use the `poteto-agent` profile inside a playbook step. Routed workflows choose their own profile. The chat that receives `/poteto-mode` runs the playbook itself. Follow the Pi adapter for worker lifecycle and supported options.",
				)
				.replace(
					/^\*\*Defaults for every `Task` call\.\*\*.*$/m,
					`**Defaults for every delegation.** Give workers file paths instead of inlining context. Use the per-role choices Pi displays from ${ROLE_FILE}; \`/setup-pstack\` writes it. Code playbooks read their own line (\`feature, refactoring\`, \`bug-fix\`, \`perf-issue\`, or \`hillclimb\`), prose and judgment read \`judgment and prose\`, and trivial edits read \`swarm workers\`. Arena and interrogate read their panel roles. Resolve unconfigured roles from the targets below using the Pi adapter. An \`inherit-parent\` or \`auto\` value uses the parent model without changing the worker profile. If the rule lacks \`# defaults: 3\`, honor its valid choices and tell the user once to rerun \`/setup-pstack\`.\n\nThese are upstream model targets, not Pi selectors.`,
				)
				.replace(
					/^\*\*Match the model to the job\.\*\*.*$/m,
					"**Match the model to the job.** Use the role's configured selector or resolve its default in `pstack_models`. The `/setup-pstack` budget sets the starting thinking level. Keep panel seats at the chosen level. Raise another role one step, up to `xhigh`, for the hardest work; lower it one step for judgment and at least two for routine work. Use only supported levels. Verification uses `swarm workers`. If the selector or thinking cannot be verified or is rejected, report the problem and resolve a supported choice explicitly. Do not silently switch models or inherit.",
				)
				.replace(
					"A second opinion is the same prompt on another vendor's model.",
					"A second opinion is the same prompt on a model with a verified different underlying vendor.",
				);
		case "skills/arena/SKILL.md":
			return text
				.replace(
					/^3\. Pick the runners.*$/m,
					"3. Use the `arena runners` line, or resolve the upstream Fable, Opus, and Gemini panel targets through the Pi adapter. Each `auto` or `inherit-parent` seat uses the parent model and counts as a seat. Verify selectors and thinking with `pstack_models` and follow the adapter for unverified or rejected seats. Keep at least two runners. Spawn additional candidates for distinct designs and repeat a model when judgment diversity doesn't matter.",
				)
				.replace(
					/^Spawn all N subagents.*$/m,
					"Submit the N candidates in parallel with `pstack_delegate` as described in the Pi adapter. Give each the task, the shared grounding path, its own output path, and instructions to produce the artifact and a short rationale naming the alternatives considered and rejected.",
				)
				.replace(
					/^After all Phase B candidates complete.*$/m,
					"After Phase B completes, pick one read-only judge from `arena cross-judge pool` in list order, or resolve the upstream Opus and Gemini targets through the Pi adapter. Use only a verified selector whose underlying vendor differs from the parent's. A routing provider does not establish the vendor; Fable and Opus share a vendor. Aliases cannot judge. If the vendor check cannot be established or no eligible model is available, skip the judge and say why. The judge scores each candidate by path label on each rubric criterion and recommends a base.",
				);
		case "skills/swarm/SKILL.md":
			return text
				.replace(
					/^3\. Pick the worker model.*$/m,
					"3. Pick from `swarm workers` or resolve its upstream Opus high target through the Pi adapter. For a model race, name each arm's selector and thinking up front. Verify each choice and report unresolved models instead of switching or inheriting silently. `auto` and `inherit-parent` are explicit parent-model choices.",
				)
				.replace(
					/^Spawn all N workers[\s\S]*?^When a worker must start.*$/m,
					"Submit the workers in parallel with `pstack_delegate` and use `pstack_workers` for their lifecycle. Give each isolated writable work as required by the Pi adapter. Name any required starting branch or commit in the brief.",
				);
		case "skills/interrogate/SKILL.md":
			return text.replace(
				"Spawn each adversary as `generalPurpose`.",
				"Use the Pi adapter's general delegate for each adversary.",
			);
		case "skills/poteto-help/SKILL.md":
			return text
				.replace("and mention once that a Custom Mode keeps it on", "and say how to invoke it in Pi")
				.replace(
					"No `~/.cursor/rules/pstack-models.mdc` means `/setup-pstack` hasn't run for this user, so every role uses its default model.",
					`If ${ROLE_FILE} is missing, default role targets must be resolved with the Pi adapter before dispatch.`,
				)
				.replace(
					"give the user the file's public copy: `https://github.com/cursor/plugins/blob/main/pstack/` followed by its path",
					`give the user the upstream file's public copy when useful: \`${UPSTREAM}/blob/${PIN}/pstack/\` followed by its path`,
				)
				.replace(
					/^1\. Install with .*$/m,
					"1. Install the Pi package. Use the [Pi adapter](../../docs/harness/pi.md) for tool and path mappings.",
				)
				.replace(/^Installing changes nothing until.*$/m, EXPLICIT_SKILLS)
				.replace(/^pstack is built for Cursor,[\s\S]*?(?=^## Start a task)/m, "")
				.replace(
					/^Whether `\/poteto-mode` stays on[\s\S]*?(?=^## Pick a skill)/m,
					"In Pi, type `/skill:poteto-mode` with the goal when you start a new task. To delegate independently, use the `poteto-agent` profile with `pstack_delegate` and follow the Pi adapter.\n\n",
				)
				.replace(
					/^(\| A skill didn't load on its own \|).*$/m,
					"$1 Type `/skill:name` to load it explicitly. An agent can read its bundled `SKILL.md` directly. |",
				)
				.replace(
					/^(\| The mode stopped applying after a few turns \|).*$/m,
					"$1 Start the next task with `/skill:poteto-mode` and a goal. |",
				)
				.replace(
					/^(\| Parallel agents overwrote each other \|).*$/m,
					"$1 Give each worker its own worktree. See the Pi adapter for local worker isolation. |",
				);
		case "skills/recall/SKILL.md":
			return text.replace(
				/^Transcripts live at .*$/m,
				"Locate Pi transcripts for the active workspace as described in the Pi adapter. Use only the requested workspace and time range.",
			);
		case "skills/show-me-your-work/SKILL.md":
			return text.replace(
				/Read this run's transcript under .*?That reads unrelated private chats\./,
				"Locate this run's Pi transcript using the adapter. Do not scan unrelated workspaces.",
			);
		case "skills/automate-me/SKILL.md":
			return text
				.replace("Cursor's built-in `create-skill` (authoring)", "Pi skill authoring")
				.replace(
					/Locate the active workspace's transcripts before fanning out\..*$/m,
					"Locate the active workspace's Pi transcripts using the adapter before fanning out. Do not read unrelated workspaces.",
				)
				.replace(
					"Use Cursor's built-in `create-skill` skill to author the skill.",
					"Author the skill in Pi's `SKILL.md` format.",
				);
		case "skills/reflect/SKILL.md":
			return text.replace(
				"Never edit a skill under `plugins/cache/`.",
				"Never edit an installed package skill in place.",
			);
		case "skills/poteto-mode/playbooks/eval.md":
			return text
				.replace(
					"runs on `claude-opus-5-5-medium-fast`",
					"uses verified medium thinking on the upstream Opus target, per the Pi adapter",
				)
				.replace(
					/Read each candidate's local transcript under .*?That crosses workspace boundaries and reads private chats from unrelated projects\./,
					"Read each candidate's recorded Pi transcript using only paths scoped to this run. Never scan unrelated workspaces.",
				);
		case "skills/poteto-mode/playbooks/session-pickup.md":
			return text.replace(
				/A local transcript under .*?\), a cloud-agent URL, or a pushed branch/,
				"A scoped Pi session transcript (see the adapter), a recorded worker result, or a pushed branch",
			);
		case "skills/poteto-mode/playbooks/authoring-a-skill.md":
			return text.replace(
				"Use the **create-skill** skill (Cursor's built-in for authoring SKILL.md files).",
				"Author a `SKILL.md` in Pi's skill format. See the Pi adapter for placement.",
			);
		case "skills/poteto-mode/playbooks/worktree-cleanup.md":
			return text
				.replace(
					"The transcript scan is slow, so background it.",
					"The Pi copy of the helper does not scan transcripts. Before treating a worktree as disposable, verify scoped activity using the Pi adapter.",
				)
				.replace("and the newest chat that touched it, then suggests a bucket", "then suggests a bucket");
		case "skills/no-comments/SKILL.md":
			return text.replace(
				'Spawn `Task` with `subagent_type: "comment-sicko"`.',
				"Spawn the `comment-sicko` profile with `pstack_delegate`.",
			);
		default:
			return text;
	}
}

function adaptWorktreeAudit(text) {
	return text
		.replace(
			/# state, uncommitted work, remote\/PR state, and the most recent chat that\n# operated in it\./,
			"# state, uncommitted work, and remote/PR state.",
		)
		.replace(/^# GNU coreutils[\s\S]*?(?=^# PR state)/m, "")
		.replace(/^# Transcripts dir:[\s\S]*?(?=^now=)/m, "")
		.replace(/^\t# Most recent chat[\s\S]*?(?=^\tcase "\$dirty")/m, "")
		.replace(/^\t\t\tif \[ "\$recent"[\s\S]*?fi ;;/m, "\t\t\tbucket=verify-recent-chat ;;")
		.replace('"$last"', '"unknown"');
}

function render(files, canonical) {
	const skillNames = [...files.keys()].flatMap((path) => SKILL.exec(path)?.[1] ?? []);
	const commands = new RegExp(`(^|[\\s\`"'>])/(?:pstack:)?(${skillNames.join("|")})(?![a-z0-9_/-])`, "gm");
	const bundled = new Set([ADAPTER]);
	for (const path of [...files.keys(), ADAPTER]) {
		for (let part = path; part !== "."; part = posix.dirname(part)) bundled.add(part);
	}
	for (const [path, file] of files) {
		if (path === "skills/poteto-mode/scripts/worktree-audit.sh") {
			file.bytes = Buffer.from(adaptWorktreeAudit(file.bytes.toString("utf8")));
		}
		if (!path.endsWith(".md")) continue;
		const before = file.bytes.toString("utf8");
		const frontmatter = /^---\n[\s\S]*?\n---\n/.exec(before)?.[0] ?? "";
		const body = SKILL.test(path) ? before.slice(frontmatter.length) : before;
		const text = adapt(path, body)
			.replace(
				/^In Claude Code, read \[the Claude Code adapter\]\(\.\.\/\.\.\/docs\/harness\/claude-code\.md\).*$/gm,
				ADAPTER_LINE,
			)
			.replace(commands, "$1/skill:$2")
			.replace(/\/principle-<name>/g, "/skill:principle-<name>")
			.replace(/~\/\.cursor\/skills\//g, "<agentDir>/skills/")
			.replace(/\.cursor\/skills\//g, ".pi/skills/")
			.replace(/\(default `claude-opus-5-5-xhigh-fast`\)/g, "(resolve the upstream default through the Pi adapter)")
			.replace(/\]\(([^)\s]+)\)/g, (link, href) => {
				const external = /^https:\/\/github\.com\/cursor\/plugins\/(tree|blob)\/main\/pstack\/([^#?]+)(.*)$/.exec(
					href,
				);
				if (!external && /^(?:[a-z][a-z0-9+.-]*:|\/|#)/i.test(href)) return link;
				const suffix = href.search(/[#?]|$/);
				const local = href.slice(0, suffix);
				const target = external?.[2] ?? posix.normalize(posix.join(posix.dirname(path), local)).replace(/\/$/, "");
				if (!canonical.has(target) || bundled.has(target)) return link;
				return `](${UPSTREAM}/${canonical.get(target)}/${PIN}/pstack/${target}${external?.[3] ?? href.slice(suffix)})`;
			});
		file.bytes = Buffer.from((SKILL.test(path) ? frontmatter : "") + text);
	}
}

function readUpstream(upstream) {
	const git = (args, input) =>
		execFileSync(
			"git",
			[
				"--no-replace-objects",
				"--no-optional-locks",
				"-c",
				"core.fsmonitor=false",
				"-c",
				"core.filemode=true",
				...args,
			],
			{
				cwd: upstream,
				env: {
					PATH: process.env.PATH,
					LANG: "C",
					GIT_NO_LAZY_FETCH: "1",
					GIT_CONFIG_NOSYSTEM: "1",
					GIT_CONFIG_GLOBAL: "/dev/null",
				},
				input,
				maxBuffer: 32 * 1024 * 1024,
				timeout: 30_000,
			},
		);
	if (
		realpathSync(git(["rev-parse", "--show-toplevel"]).toString().trim()) !== upstream ||
		git(["rev-parse", "--verify", "HEAD"]).toString().trim() !== PIN
	) {
		throw new Error(`Expected the upstream checkout root at ${PIN}.`);
	}
	if (git(["status", "--porcelain=v1", "--untracked-files=no"]).length) {
		throw new Error("The upstream checkout has tracked modifications.");
	}
	if (
		git(["ls-files", "-v", "-z"])
			.toString()
			.split("\0")
			.some((entry) => /^[a-zS] /.test(entry))
	) {
		throw new Error("The upstream checkout has tracked paths that Git skips when checking modifications.");
	}
	const entries = git(["ls-tree", "-rtz", PIN, "--", "pstack", SOURCE]).toString().split("\0").filter(Boolean);
	const files = new Map();
	const canonical = new Map();
	for (const entry of entries) {
		const [, mode, kind, hash, path] = /^(\d+) (\w+) ([a-f0-9]+)\t(.+)$/s.exec(entry);
		if (path.startsWith("pstack/")) canonical.set(path.slice("pstack/".length), kind);
		if (kind === "tree" || !path.startsWith(SOURCE)) continue;
		const name = path.slice(SOURCE.length);
		if (OMIT.has(name)) continue;
		if (
			!/^(100644|100755)$/.test(mode) ||
			posix.normalize(name) !== name ||
			name.startsWith("/") ||
			name === ".." ||
			name.startsWith("../") ||
			name.includes("\\")
		) {
			throw new Error(`Unexpected upstream entry: ${JSON.stringify(path)} (${mode}).`);
		}
		files.set(name, { hash, executable: mode === "100755" });
	}
	if (!files.has("README.md") || !files.has("LICENSE") || !files.has("skills/poteto-mode/SKILL.md")) {
		throw new Error("The pinned Claude Code resource tree is incomplete.");
	}
	const blobs = git(["cat-file", "--batch"], `${[...files.values()].map(({ hash }) => hash).join("\n")}\n`);
	let start = 0;
	for (const file of files.values()) {
		const end = blobs.indexOf(10, start);
		const header = blobs.toString("ascii", start, end);
		const [, hash, size] = /^([a-f0-9]+) blob (\d+)$/.exec(header) ?? [];
		const next = end + 1 + Number(size);
		if (hash !== file.hash || blobs[next] !== 10) throw new Error("Unexpected reply from git cat-file.");
		file.bytes = blobs.subarray(end + 1, next);
		start = next + 1;
	}
	return { files, canonical };
}

function compareBundle(files) {
	const drift = [];
	const unknown = [];
	const seen = new Set();
	function walk(folder = "") {
		const dir = join(OUT, folder);
		const type = lstatSync(dir, { throwIfNoEntry: false });
		if (!type) return;
		if (!type.isDirectory()) throw new Error(`Not a real resource directory: ${dir}`);
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const path = posix.join(folder, entry.name);
			if (path === ADAPTER) continue;
			if (entry.isDirectory()) {
				walk(path);
				continue;
			}
			const expected = files.get(path);
			if (!expected || !entry.isFile()) {
				unknown.push(path);
				continue;
			}
			const fullPath = join(OUT, path);
			seen.add(path);
			if (
				!expected.bytes.equals(readFileSync(fullPath)) ||
				expected.executable !== ((lstatSync(fullPath).mode & 0o111) !== 0)
			)
				drift.push(path);
		}
	}
	walk();
	return { drift: drift.concat([...files.keys()].filter((path) => !seen.has(path))), unknown };
}

function main() {
	const args = process.argv.slice(2);
	const check = args.includes("--check");
	const [upstream] = args.filter((arg) => arg !== "--check");
	if (!upstream || upstream.startsWith("-") || args.length !== (check ? 2 : 1)) {
		throw new Error("Usage: node scripts/build-pi-resources.mjs <upstream-checkout> [--check]");
	}
	const { files, canonical } = readUpstream(realpathSync(upstream));
	render(files, canonical);
	const { drift, unknown } = compareBundle(files);
	if (unknown.length) {
		throw new Error(`Unexpected paths in bundle (not overwritten or deleted): ${JSON.stringify(unknown.sort())}`);
	}
	if (check && drift.length) {
		throw new Error(
			`Pi bundle is out of date: ${drift.length} paths, starting with ${JSON.stringify(drift.sort().slice(0, 10))}`,
		);
	}
	if (drift.length) {
		mkdirSync(OUT, { recursive: true });
		const temporary = mkdtempSync(join(dirname(OUT), ".pi-bundle-"));
		try {
			const staged = join(temporary, "resource");
			for (const path of drift) {
				const { bytes, executable } = files.get(path);
				const target = join(OUT, path);
				mkdirSync(dirname(target), { recursive: true });
				writeFileSync(staged, bytes, { flag: "wx" });
				chmodSync(staged, executable ? 0o755 : 0o644);
				renameSync(staged, target);
			}
		} finally {
			rmSync(temporary, { recursive: true, force: true });
		}
	}
	console.log(`Pi bundle ${check ? "is up to date" : "generated"} (${files.size} files from ${PIN}).`);
}

try {
	main();
} catch (error) {
	console.error(error.message);
	process.exitCode = 1;
}
