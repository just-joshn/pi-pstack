import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { access, copyFile, mkdir, mkdtemp, readFile, realpath, rm, watch, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { RpcClient } from "@earendil-works/pi-coding-agent";

const repository = fileURLToPath(new URL("../", import.meta.url));
const host = join(repository, "node_modules", "@earendil-works", "pi-coding-agent");
const hostPackage = JSON.parse(await readFile(join(host, "package.json"), "utf8"));
const cli = join(host, hostPackage.bin.pi);
const scratch = await mkdtemp(join(tmpdir(), "pstack-pi-check-"));
const home = join(scratch, "home");
const profile = join(scratch, "profile");
const workspace = join(scratch, "workspace");
const worktree = join(scratch, "worktree");
const executionEnv = {
	PATH: process.env.PATH,
	...(process.platform === "win32" ? { SystemRoot: process.env.SystemRoot, USERPROFILE: home } : {}),
	HOME: home,
	XDG_CONFIG_HOME: home,
	XDG_CACHE_HOME: home,
	PI_CODING_AGENT_DIR: profile,
	PI_OFFLINE: "1",
	GIT_CONFIG_NOSYSTEM: "1",
};
for (const key of Object.keys(process.env)) {
	if (!(key in executionEnv) && key !== "NODE_V8_COVERAGE") delete process.env[key];
}
Object.assign(process.env, executionEnv);
const argIndex = process.argv.indexOf("--tarball-out");
const packedOutput = argIndex < 0 ? undefined : resolve(process.argv[argIndex + 1]);
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const run = (command, args, cwd = workspace) =>
	execFileSync(command, args, {
		cwd,
		encoding: "utf8",
		timeout: 30_000,
		env: executionEnv,
	});
const pi = (...args) => run(process.execPath, [cli, "--agent-dir", profile, ...args]);
const rpc = new RpcClient({ cliPath: cli, cwd: workspace, args: ["--no-session", "--no-approve"] });
const events = [];
const evidence = process.argv.includes("--keep") ? [] : undefined;
const unlisten = rpc.onEvent((event) => {
	events.push(event);
	evidence?.push(event);
});

async function when(predicate, reason) {
	const existing = events.find(predicate);
	if (existing) return existing;
	const signal = AbortSignal.timeout(20_000);
	const match = Promise.withResolvers();
	const unsubscribe = rpc.onEvent((event) => {
		if (predicate(event)) match.resolve(event);
	});
	const expire = () => match.reject(new Error(`${reason}\n${JSON.stringify(events.slice(-5)).slice(-4000)}`));
	signal.addEventListener("abort", expire, { once: true });
	try {
		return await match.promise;
	} finally {
		signal.removeEventListener("abort", expire);
		unsubscribe();
	}
}

const completedTool = (event) => event.type === "tool_execution_end";

async function prompt(text) {
	events.length = 0;
	assert.equal(await rpc.prompt(text), "started");
	await when((event) => event.type === "agent_settled", "Pi did not settle");
	return events.filter(completedTool);
}

async function reset() {
	assert.deepEqual(await rpc.newSession(), { cancelled: false });
	assert.equal((await rpc.setModel("fixture", "active")).id, "active");
	await rpc.setThinkingLevel("high");
}

async function waitForFile(path) {
	const cancel = new AbortController();
	const target = basename(path);
	const changes = watch(dirname(path), { signal: AbortSignal.any([cancel.signal, AbortSignal.timeout(15_000)]) });
	try {
		const first = changes.next();
		void first.catch(() => {});
		if (
			await access(path).then(
				() => true,
				() => false,
			)
		)
			return;
		if ((await first).value?.filename === target) return;
		for await (const change of changes) if (change.filename === target) return;
	} finally {
		cancel.abort();
		await changes.return?.();
	}
}

function dispatch(args) {
	return JSON.stringify({ agent: "explore", task: "read the marker", background: false, ...args });
}

try {
	await Promise.all([mkdir(home), mkdir(workspace), mkdir(join(profile, "extensions"), { recursive: true })]);
	await copyFile(
		join(repository, "verification/fixture-provider.ts"),
		join(profile, "extensions", "fixture-provider.ts"),
	);
	await writeFile(
		join(profile, "settings.json"),
		JSON.stringify({
			defaultProvider: "fixture",
			defaultModel: "saved",
			defaultThinkingLevel: "low",
		}),
	);
	await writeFile(join(profile, "pstack-models.md"), "# fixture role marker\nswarm workers: inherit-parent\n");
	await writeFile(join(workspace, "marker.txt"), "LOCAL_WORKSPACE_MARKER");
	run("git", ["init", "-q"]);
	run("git", [
		"-c",
		"user.name=Fixture",
		"-c",
		"user.email=fixture@example.invalid",
		"commit",
		"--allow-empty",
		"-qm",
		"Fixture",
	]);
	run("git", ["worktree", "add", "-q", "--detach", worktree, "HEAD"]);
	await writeFile(join(worktree, "marker.txt"), "LINKED_WORKTREE_MARKER");

	assert.equal(pi("--version").trim(), "1.10.0");
	let installedPath;
	if (process.argv.includes("--source")) {
		installedPath = await realpath(repository);
	} else {
		const packReport = JSON.parse(
			run(npm, ["pack", "--ignore-scripts", "--json", "--pack-destination", scratch], repository),
		);
		const packed = Array.isArray(packReport) ? packReport[0] : packReport["@justjoshn/pstack-pi-adaptor"];
		assert.ok(packed, "Missing pstack package in npm pack output");
		const paths = new Set(packed.files.map((file) => file.path));
		for (const path of [
			"extensions/pi.ts",
			"src/pi-child.ts",
			"CHANGELOG.md",
			"bundle/docs/harness/pi.md",
			"bundle/LICENSE",
			"bundle/skills/poteto-mode/worker.md",
			"bundle/skills/no-comments/SKILL.md",
		])
			assert.ok(paths.has(path), `Missing ${path} from the tarball`);
		assert.ok([...paths].every((path) => !path.startsWith("verification/") && !path.startsWith("node_modules/")));
		const tarball = join(scratch, packed.filename);
		const installDir = join(scratch, "npm-install");
		await mkdir(installDir);
		run(npm, [
			"install",
			"--ignore-scripts",
			"--offline",
			"--legacy-peer-deps",
			"--no-audit",
			"--no-fund",
			"--prefix",
			installDir,
			tarball,
		]);
		if (packedOutput) {
			await mkdir(dirname(packedOutput), { recursive: true });
			await copyFile(tarball, packedOutput);
		}
		installedPath = await realpath(join(installDir, "node_modules", "@justjoshn", "pstack-pi-adaptor"));
	}
	pi("install", installedPath);
	assert.ok(pi("list").includes(installedPath));
	await rpc.start();
	await rpc.setModel("fixture", "active");
	await rpc.setThinkingLevel("high");
	const commands = await rpc.getCommands();
	for (const skill of ["poteto-mode", "no-comments", "setup-pstack"]) {
		assert.ok(
			commands.some(({ name, source }) => name === `skill:${skill}` && source === "skill"),
			`Missing skill:${skill}`,
		);
	}
	console.log("Installed package discovered with Poteto Mode, No Comments, and Setup pstack.");

	events.length = 0;
	assert.equal(await rpc.prompt("/skill:no-comments review sample"), "started");
	const published = await when(
		(event) =>
			event.type === "message_end" &&
			event.message.role === "custom" &&
			event.message.customType === "pstack-worker-done",
		"Missing reviewer completion",
	);
	assert.match(String(published.message.content), /Explicit model fixture-google\/gemini-probe, thinking medium/);
	assert.match(String(published.message.content), /Yes\.\.\. Ha ha ha\.\.\. Yes!/);
	await access(join(profile, "parent-continued"));
	const answer = await when(
		(event) =>
			event.type === "message_end" &&
			event.message.role === "assistant" &&
			JSON.stringify(event.message.content).includes("Review received."),
		"Missing reply after reviewer completion",
	);
	assert.equal(answer.message.model, "active");
	await when(
		(event) => event.type === "agent_settled" && events.indexOf(event) > events.indexOf(answer),
		"Review did not settle",
	);
	console.log(
		"No Comments used the restricted reviewer, continued while it was blocked, and received its non-Claude completion.",
	);

	for (const model of [undefined, "auto", "inherit-parent"]) {
		await reset();
		const [result] = await prompt(dispatch({ model }));
		assert.equal(result.isError, false);
		const text = JSON.stringify(result.result.content);
		assert.match(text, /Inherited parent model fixture\/active, thinking high/);
		assert.match(text, /fixture\/active:high.*LOCAL_WORKSPACE_MARKER/);
		console.log(`${model ?? "omitted model"} used the active parent model and thinking in the local workspace.`);
	}

	await reset();
	await rpc.setModel("fixture", "router");
	await rpc.setThinkingLevel("high");
	const [routed] = await prompt(dispatch({ model: "auto" }));
	assert.equal(routed.isError, false);
	const routerOutput = JSON.stringify(routed.result.content);
	assert.match(routerOutput, /Inherited parent selection fixture\/router, thinking high/);
	assert.match(routerOutput, /responses from fixture\/active.*does not verify model diversity/);
	assert.match(routerOutput, /fixture\/active:medium.*LOCAL_WORKSPACE_MARKER/);
	console.log("A routed parent selection reported both the inherited selector and the physical response model.");

	await reset();
	const [routedOverride] = await prompt(dispatch({ model: "fixture/router", task: "unexpected router dispatch" }));
	assert.equal(routedOverride.isError, true);
	assert.match(JSON.stringify(routedOverride.result.content), /Choose a physical model/);
	await assert.rejects(access(join(profile, "unexpected-router-dispatch")), { code: "ENOENT" });

	await reset();
	const [override] = await prompt(
		dispatch({ model: "fixture-google/gemini-probe", thinking: "medium", cwd: worktree }),
	);
	assert.equal(override.isError, false);
	assert.match(JSON.stringify(override.result.content), /fixture-google\/gemini-probe:medium.*LINKED_WORKTREE_MARKER/);
	console.log("An explicit non-Claude selector used the registered linked worktree.");

	await reset();
	const [withoutThinking] = await prompt(dispatch({ model: "fixture-google/gemini-probe" }));
	assert.equal(withoutThinking.isError, false);
	assert.match(
		JSON.stringify(withoutThinking.result.content),
		/Explicit model fixture-google\/gemini-probe, thinking low/,
	);

	await reset();
	const [bounded] = await prompt(dispatch({ task: "long output" }));
	const boundedText = bounded.result.content[0].text;
	assert.equal(bounded.isError, false);
	assert.match(boundedText, /Output truncated/);
	assert.ok(!boundedText.includes("\u001b") && Buffer.byteLength(boundedText) < 13_000);
	console.log(
		"Omitted explicit thinking used Pi's child default. Long child output was bounded and terminal controls were removed.",
	);

	await reset();
	const peers = await prompt(
		JSON.stringify([
			{ agent: "general-purpose", task: "profile check", background: false },
			{ agent: "poteto-agent", task: "profile check", background: false, model: "auto" },
		]),
	);
	assert.equal(peers.length, 2);
	assert.ok(peers.every((event) => !event.isError));
	const profiles = peers.map((event) => JSON.stringify(event.result.content)).join("\n");
	assert.match(profiles, /general fixture\/active:high write:true nested:false/);
	assert.match(profiles, /poteto fixture\/active:high write:true nested:false/);
	console.log("Parallel general and Poteto workers used their respective profiles and returned both results.");

	const printEvents = pi(
		"-p",
		"--mode",
		"json",
		"--no-session",
		"--no-approve",
		"--model",
		"fixture/active",
		"--thinking",
		"high",
		"--tools",
		"read,pstack_delegate",
		JSON.stringify({
			agent: "general-purpose",
			task: "profile check solo",
		}),
	)
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
	const printResult = printEvents.find(completedTool);
	assert.equal(printResult.isError, false);
	assert.match(JSON.stringify(printResult.result.content), /general fixture\/active:high write:false nested:false/);
	console.log("One-shot JSON dispatch waited for a result and did not re-enable a tool disabled by the parent.");

	const askEvents = pi(
		"-p",
		"--mode",
		"json",
		"--no-session",
		"--no-approve",
		"--model",
		"fixture/active",
		"ask fixture",
	)
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
	assert.match(JSON.stringify(askEvents.find(completedTool).result.content), /Ask the user in ordinary chat/);

	for (const [args, error] of [
		[{ model: "fixture-google/gemini-prob" }, /exact model is unavailable/],
		[{ model: "gemini-probe" }, /exact provider\/model ID/],
		[{ model: "fixture-google/gemini-probe", thinking: "xhigh" }, /thinking level is unsupported/],
		[{ model: "auto", thinking: "medium" }, /parent's active thinking level/],
		[{ cwd: home }, /registered worktree/],
		[{ cwd: "../home" }, /absolute path/],
	]) {
		await reset();
		const [result] = await prompt(dispatch(args));
		assert.equal(result.isError, true);
		assert.match(JSON.stringify(result.result.content), error);
	}
	console.log("Invalid selectors, thinking levels, and workspace overrides failed without falling back.");

	await reset();
	const [providerError] = await prompt(dispatch({ task: "provider failure" }));
	assert.equal(providerError.isError, true);
	assert.match(JSON.stringify(providerError.result.content), /did not produce a complete answer/);

	await reset();
	const [listed] = await prompt("list models");
	assert.match(JSON.stringify(listed.result.content), /fixture-google\/gemini-probe/);
	await reset();
	await prompt("model rules");
	assert.equal(await rpc.getLastAssistantText(), "Role rule loaded.");

	await reset();
	const [started] = await prompt(dispatch({ task: "cancel me", background: true }));
	const worker = started.result.content[0].text.match(/worker-\d+/)?.[0];
	assert.ok(worker);
	await waitForFile(join(profile, "cancel-started"));
	const [listedWorkers] = await prompt("list workers");
	assert.match(JSON.stringify(listedWorkers.result.content), new RegExp(`${worker}: running`));
	const cancellationEvents = await prompt(JSON.stringify({ id: worker, cancel: true }));
	const cancelled = cancellationEvents.find((event) => event.toolName === "pstack_workers");
	assert.ok(cancelled);
	assert.match(JSON.stringify(cancelled.result.content), /cancelled/);
	await reset();
	const [empty] = await prompt("list workers");
	assert.match(JSON.stringify(empty.result.content), /No workers/);
	console.log("Model catalogue, per-profile rule injection, and explicit cancellation passed.");
} finally {
	unlisten();
	await rpc.stop();
	if (evidence) {
		await writeFile(join(scratch, "events.json"), JSON.stringify(evidence, null, 2));
		console.log(`Fixture and events: ${scratch}`);
	} else {
		await rm(scratch, { recursive: true, force: true });
	}
}
