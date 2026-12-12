import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { constants, copyFile, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { after, before, test as nodeTest } from "node:test";
import { promisify } from "node:util";
import { provider, reply, textOf, toolCalls } from "./provider.mjs";

const exec = promisify(execFile);
const root = resolve(import.meta.dirname, "../..");
const piPackage = join(root, "node_modules/@earendil-works/pi-coding-agent");
const { bin } = JSON.parse(await readFile(join(piPackage, "package.json"), "utf8"));
const pi = join(piPackage, bin.pi);
const npm = process.env.npm_execpath;
const tarballOut = process.env.PSTACK_TARBALL_OUT;
const osEnvKeys = process.platform === "win32" ? ["PATH", "SystemRoot", "ComSpec", "PATHEXT", "TEMP", "TMP"] : ["PATH"];
const baseArgs = ["--offline", "--model", "fixture/parent"];
const deadline = 25_000;
const workspaces = [];
const holdParallel = [];
const role = "general-purpose";
const question = ["pstack_question", { question: "Pick a fixture", options: ["First", "Second"] }];
let endpoint;
let workspace;
let checks = 0;
let passed = 0;

function test(name, options, runCheck) {
	if (!options.skip) checks++;
	nodeTest(name, options, async ({ signal }) => {
		await runCheck();
		if (!signal.aborted) passed++;
	});
}

function dispatch(record, res) {
	const {
		body: { model, messages },
		user,
		system,
		afterTool,
		lastText,
	} = record;
	if (system.includes("WORKER_FIXTURE_SCOPE") || user.includes("worker-fixture:")) {
		if (afterTool) return reply(res, model, `worker saw: ${lastText}`);
		if (user.includes("worker-fixture:ok")) return toolCalls(res, model, ["read", { path: "allowed.txt" }]);
		if (user.includes("worker-fixture:blocked")) return toolCalls(res, model, ["read", { path: "blocked.txt" }]);
		if (user.includes("worker-fixture:grep")) {
			return toolCalls(res, model, ["grep", { pattern: "ALLOWED_FILE", path: "allowed.txt" }]);
		}
		if (user.includes("worker-fixture:error")) {
			res.writeHead(400, { "content-type": "application/json" });
			res.end(
				JSON.stringify({ error: { message: "Intentional fixture provider error", type: "invalid_request_error" } }),
			);
			return;
		}
		if (user.includes("worker-fixture:abort")) {
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.flushHeaders();
			workspace.abortStarted.resolve();
			res.once("close", () => workspace.abortClosed.resolve());
			return;
		}
		if (user.includes("worker-fixture:parallel")) {
			holdParallel.push({ res, model, id: /parallel-[12]/.exec(user)?.[0] });
			if (holdParallel.length === 2) {
				for (const child of holdParallel.splice(0)) reply(child.res, child.model, child.id);
			}
			return;
		}
	}
	if (user.includes("ROUTE_FIXTURE")) {
		const skillFile = /<skill name="poteto-mode" location="([^"]+)">/.exec(user)?.[1];
		assert.ok(skillFile, "Pi supplies the installed skill path");
		if (!afterTool) {
			const link = /\]\(([^)\s]+\/pi\.md)\)/.exec(user)?.[1];
			assert.ok(link, "poteto-mode points to the Pi guide");
			return toolCalls(res, model, ["read", { path: resolve(dirname(skillFile), link) }]);
		}
		const reads = messages.filter(({ role }) => role === "tool").length;
		if (reads === 1) {
			assert.match(lastText, /Run another pstack skill/);
			assert.match(lastText, /^\| Cursor \| Pi \|$/m);
			assert.deepEqual(lastText.match(/^## .+$/gm), [
				"## Tools",
				"## Subagent fields",
				"## Models",
				"## setup-pstack",
				"## Paths",
				"## Cursor-only features",
			]);
			return toolCalls(res, model, ["read", { path: resolve(dirname(skillFile), "../unslop/SKILL.md") }]);
		}
		if (reads === 2) {
			assert.match(lastText, /# Unslop/);
			return toolCalls(res, model, [
				"read",
				{ path: resolve(dirname(skillFile), "../principle-prove-it-works/SKILL.md") },
			]);
		}
		assert.match(lastText, /# Prove It Works/);
		return reply(res, model, "ROUTE_COMPLETE");
	}
	if (afterTool) {
		const results = messages
			.slice(messages.findLastIndex(({ role }) => role === "assistant") + 1)
			.filter(({ role }) => role === "tool")
			.map(({ content }) => textOf(content));
		return reply(res, model, results.join("\n"));
	}
	if (user === "QUESTION_FIXTURE") return toolCalls(res, model, question);
	if (user === "QUESTION_INVALID") {
		return toolCalls(res, model, ["pstack_question", { question: "Pick", options: ["Same", "Same"] }]);
	}
	if (user === "LIST_MODELS") return toolCalls(res, model, ["pstack_models", { filter: "fixture/" }]);
	if (user === "SESSION_FILE") return toolCalls(res, model, ["pstack_session", {}]);
	if (user === "DELEGATE_OK") {
		return toolCalls(res, model, [
			"pstack_delegate",
			{
				role: "poteto-agent",
				task: "worker-fixture:ok",
				model: "fixture/worker",
				thinking: "high",
			},
		]);
	}
	if (user === "DELEGATE_BLOCKED") {
		return toolCalls(res, model, ["pstack_delegate", { role, task: "worker-fixture:blocked" }]);
	}
	if (user === "DELEGATE_EXPLORE") {
		return toolCalls(res, model, ["pstack_delegate", { role: "explore", task: "worker-fixture:grep" }]);
	}
	if (user === "DELEGATE_ERROR") {
		return toolCalls(res, model, ["pstack_delegate", { role, task: "worker-fixture:error" }]);
	}
	if (user === "DELEGATE_BAD_INPUT") {
		return toolCalls(
			res,
			model,
			["pstack_delegate", { role: "not-a-role", task: "worker-fixture:unused" }],
			["pstack_delegate", { role, task: "worker-fixture:unused", model: "fixture/missing" }],
			["pstack_delegate", { role, task: "worker-fixture:unused", model: "fixture/parent", thinking: "xhigh" }],
		);
	}
	if (user === "DELEGATE_PARALLEL") {
		return toolCalls(
			res,
			model,
			["pstack_delegate", { role, task: "worker-fixture:parallel-1" }],
			["pstack_delegate", { role, task: "worker-fixture:parallel-2" }],
		);
	}
	if (user === "DELEGATE_ABORT") {
		return toolCalls(res, model, ["pstack_delegate", { role, task: "worker-fixture:abort" }]);
	}
	reply(res, model, "FIXTURE_OK");
}

async function prepare() {
	const temp = await realpath(await mkdtemp(join(tmpdir(), "pstack-verify-")));
	workspaces.push(temp);
	const home = join(temp, "home");
	const agent = join(home, "agent");
	const cwd = join(temp, "project");
	await Promise.all([mkdir(agent, { recursive: true }), mkdir(cwd)]);
	const env = {
		HOME: home,
		USERPROFILE: home,
		XDG_CONFIG_HOME: join(home, ".config"),
		PI_CODING_AGENT_DIR: agent,
		TERM: "dumb",
	};
	for (const key of osEnvKeys) {
		const value = process.env[key];
		if (value !== undefined) env[key] = value;
	}
	const fixture = join(agent, "fixture.ts");
	await Promise.all([
		writeFile(join(cwd, "allowed.txt"), "ALLOWED_FILE"),
		writeFile(join(cwd, "blocked.txt"), "BLOCKED_FILE_CONTENT"),
		writeFile(
			fixture,
			`
export default function (pi) {
	pi.on("tool_call", (event) => {
		if (event.toolName === "read" && event.input.path === "blocked.txt") {
			return { block: true, reason: "DENIED_BY_PARENT" };
		}
	});
	pi.registerCommand("fixture-reload", { description: "Reload Pi", handler: async (_args, ctx) => { await ctx.reload(); } });
}
`,
		),
		writeFile(
			join(agent, "settings.json"),
			JSON.stringify({
				extensions: [fixture],
				retry: { enabled: false },
				defaultTools: ["+grep", "+find", "+ls"],
				enableAnalytics: false,
			}),
		),
		writeFile(
			join(agent, "models.json"),
			JSON.stringify({
				providers: {
					fixture: {
						api: "openai-completions",
						apiKey: "fixture-not-a-secret",
						baseUrl: endpoint.baseUrl,
						compat: { supportsReasoningEffort: true, thinkingFormat: "openai" },
						models: [{ id: "parent" }, { id: "worker", reasoning: true }],
					},
				},
			}),
		),
	]);
	const packArgs = [npm, "pack", "--json", "--ignore-scripts", "--pack-destination", temp];
	const packed = await exec(process.execPath, packArgs, { cwd: root, env, timeout: deadline });
	const reports = JSON.parse(packed.stdout);
	const [tarball] = Array.isArray(reports) ? reports : Object.values(reports);
	const archive = join(temp, tarball.filename);
	await exec("tar", ["-xzf", archive, "-C", temp], { env, timeout: deadline });
	const pkg = join(temp, "package");
	if (process.env.NODE_V8_COVERAGE) env.NODE_V8_COVERAGE = process.env.NODE_V8_COVERAGE;
	if (process.env.PSTACK_COVERAGE_NODE_OPTIONS) env.NODE_OPTIONS = process.env.PSTACK_COVERAGE_NODE_OPTIONS;
	const stdout = (await exec(process.execPath, [pi, "install", pkg], { cwd, env, timeout: deadline })).stdout;
	assert.match(stdout, /Installed/);
	return { cwd, env, agent, pkg, archive, tarball };
}

async function run(...args) {
	const command = exec(process.execPath, [pi, ...args], {
		cwd: workspace.cwd,
		env: workspace.env,
		timeout: deadline,
	});
	command.child.stdin.end();
	const result = await command;
	assert.equal(result.stderr.trim(), "", result.stderr);
	return result.stdout.trim();
}

function deferred() {
	return Promise.withResolvers();
}

function rpc(args = ["--no-session"]) {
	const child = spawn(process.execPath, [pi, "--mode", "rpc", ...baseArgs, ...args], {
		cwd: workspace.cwd,
		env: workspace.env,
	});
	const lines = createInterface({ input: child.stdout });
	const events = [];
	const pending = new Set();
	let errors = "";
	let id = 0;
	const closed = once(child, "close");
	child.stderr.on("data", (chunk) => {
		errors += chunk;
	});
	const send = (event) => child.stdin.write(`${JSON.stringify(event)}\n`);
	lines.on("line", (line) => {
		const event = JSON.parse(line);
		events.push(event);
		for (const observe of pending) observe();
	});
	function waitFor(predicate, from = 0) {
		return new Promise((resolve, reject) => {
			const timeout = setTimeout(() => {
				pending.delete(observe);
				reject(
					new Error(
						`RPC event missing: ${predicate.toString()}\n${errors}\n${JSON.stringify(events.slice(from).map((event) => event.type))}`,
					),
				);
			}, deadline);
			function observe() {
				const match = events.slice(from).find(predicate);
				if (match === undefined) return;
				pending.delete(observe);
				clearTimeout(timeout);
				resolve(match);
			}
			pending.add(observe);
			observe();
		});
	}
	async function command(type, data = {}) {
		const requestId = String(++id);
		send({ type, id: requestId, ...data });
		const result = await waitFor((event) => event.type === "response" && event.id === requestId);
		assert.equal(result.success, true, JSON.stringify(result));
		return result.data;
	}
	async function prompt(message) {
		const start = events.length;
		const reply = await command("prompt", { message });
		if (reply.disposition === "started") await waitFor((event) => event.type === "agent_settled", start);
		return events.slice(start);
	}
	async function close() {
		child.stdin.end();
		const timer = setTimeout(() => child.kill(), 2000);
		try {
			const [code] = await closed;
			assert.equal(code, 0, errors);
			assert.equal(errors.trim(), "");
		} finally {
			clearTimeout(timer);
		}
	}
	return { command, prompt, waitFor, send, close, events };
}

function toolResult(events, name) {
	const result = events.findLast((event) => event.type === "tool_execution_end" && event.toolName === name);
	assert.ok(result, `Expected a result for ${name}`);
	return { ...result, text: textOf(result.result.content) };
}

before(async () => {
	assert.ok(npm && isAbsolute(npm), "Run npm test so npm_execpath points to the npm CLI.");
	if (tarballOut !== undefined) assert.ok(isAbsolute(tarballOut), "PSTACK_TARBALL_OUT must be an absolute path.");
	endpoint = await provider(dispatch);
	workspace = await prepare();
});

after(async () => {
	try {
		await endpoint?.close();
		assert.deepEqual(endpoint?.errors ?? [], []);
		if (tarballOut && passed === checks) {
			await copyFile(workspace.archive, tarballOut, constants.COPYFILE_EXCL);
		}
	} finally {
		for (const temp of workspaces) await rm(temp, { recursive: true, force: true });
	}
});

test("P1/P2/P3: tarball discovery, hidden invocation, cross-skill reads, and reload", { timeout: 60_000 }, async () => {
	assert.equal(await run("--version"), "1.10.0");
	assert.match(await run("list"), /package/);
	const packed = workspace.tarball.files.map(({ path }) => path);
	const pstack = "harness/pstack/pi";
	const manifest = JSON.parse(await readFile(join(workspace.pkg, "package.json"), "utf8"));
	assert.deepEqual(manifest.pi, { extensions: ["./src/index.ts"], skills: [`./${pstack}/skills`] });
	assert.ok(packed.includes(`${pstack}/LICENSE`));
	assert.ok(packed.includes(`${pstack}/README.md`));
	assert.ok(packed.includes(`${pstack}/agents/poteto-agent.md`));
	assert.ok(packed.includes(`${pstack}/docs/guide/01-setup.md`));
	assert.deepEqual(
		packed.filter((path) => path.startsWith(`${pstack}/docs/harness/`)),
		[`${pstack}/docs/harness/pi.md`],
	);
	assert.ok(
		packed.every((path) => !/^(?:bundle|test|scripts|node_modules|\.claude-plugin|docs\/agent-rules)\//.test(path)),
	);
	assert.ok(!packed.some((path) => path === "plugin.json" || path.startsWith(`${pstack}/.claude-plugin/`)));
	const discovered = (await readdir(join(workspace.pkg, pstack, "skills"))).sort();
	assert.equal(discovered.length, 60);
	const client = rpc();
	try {
		const skills = async () =>
			(await client.command("get_commands")).commands
				.filter(({ source }) => source === "skill")
				.map(({ name }) => name)
				.sort();
		const expected = discovered.map((name) => `skill:${name}`);
		assert.deepEqual(await skills(), expected);
		const output = await client.prompt("/skill:poteto-mode ROUTE_FIXTURE");
		assert.ok(
			output.some((event) => event.type === "message_end" && textOf(event.message.content) === "ROUTE_COMPLETE"),
		);
		const request = endpoint.requests.find(({ user }) => user.includes("ROUTE_FIXTURE"));
		assert.match(request.system, /<name>setup-pstack<\/name>/);
		assert.doesNotMatch(request.system, /<name>poteto-mode<\/name>|<name>principle-prove-it-works<\/name>/);
		assert.equal(request.tools.filter((name) => name === "pstack_delegate").length, 1);
		await client.prompt("/fixture-reload");
		assert.deepEqual(await skills(), expected);
		const again = await client.prompt("/skill:principle-prove-it-works AFTER_RELOAD");
		assert.ok(again.some((event) => event.type === "agent_settled"));
		assert.match(endpoint.requests.at(-1).user, /# Prove It Works[\s\S]*AFTER_RELOAD/);
		assert.equal(endpoint.requests.at(-1).tools.filter((name) => name === "pstack_delegate").length, 1);
	} finally {
		await client.close();
	}
	const setupPage = join(workspace.pkg, pstack, "docs/guide/01-setup.md");
	const setup = await readFile(setupPage, "utf8");
	const adaptorLink = setup.match(/\[Pi adaptor\]\(([^)]+)\)/)?.[1];
	assert.equal(adaptorLink, "../harness/pi.md");
	assert.match(await readFile(resolve(dirname(setupPage), adaptorLink), "utf8"), /^# pstack in Pi/);
	assert.match(setup, /^pi install "\$PWD"$/m);
	assert.doesNotMatch(setup, /\/add-plugin|\/plugin install|\.cursor\/|\.claude\//);
	const setupCommand = setup.match(/^\/skill:setup-pstack$/m)?.[0];
	assert.ok(setupCommand);
	assert.equal(await run(...baseArgs, "--print", "--no-session", setupCommand), "FIXTURE_OK");
	assert.match(endpoint.requests.at(-1).user, /# Setup pstack/);
	assert.equal(await run(...baseArgs, "--print", "--no-session", "/skill:unslop PRINT_ARG"), "FIXTURE_OK");
	assert.match(endpoint.requests.at(-1).user, /# Unslop[\s\S]*PRINT_ARG/);
	await run(...baseArgs, "--print", "--no-session", "/skill:missing-fixture MISSING_ARG");
	assert.doesNotMatch(endpoint.requests.at(-1).user, /<skill name="missing-fixture"/);
});

test("P3: the terminal /reload command keeps the installed skill invocable", {
	skip: process.platform === "win32" || process.env.PSTACK_TUI !== "1",
	timeout: 30_000,
}, async () => {
	await exec(
		"python3",
		[join(import.meta.dirname, "reload-tui.py"), process.execPath, pi, ...baseArgs, "--no-session"],
		{ cwd: workspace.cwd, env: { ...workspace.env, TERM: "xterm-256color" }, timeout: deadline },
	);
	assert.match(endpoint.requests.at(-1).user, /# Prove It Works[\s\S]*AFTER_NATIVE_RELOAD/);
});

test("P4: RPC questions accept and dismiss; noninteractive and invalid input do not select", {
	timeout: 60_000,
}, async () => {
	const client = rpc();
	try {
		for (const response of [{ value: "Second" }, { cancelled: true }]) {
			const start = client.events.length;
			const run = client.prompt("QUESTION_FIXTURE");
			const dialog = await client.waitFor(
				(event) => event.type === "extension_ui_request" && event.method === "select",
				start,
			);
			assert.deepEqual(dialog.options, ["First", "Second"]);
			client.send({ type: "extension_ui_response", id: dialog.id, ...response });
			const result = toolResult(await run, "pstack_question");
			assert.equal(result.isError, false);
			assert.match(result.text, response.cancelled ? /dismissed/ : /Selected option: Second/);
		}
		const rejected = await client.prompt("QUESTION_INVALID");
		assert.equal(toolResult(rejected, "pstack_question").isError, true);
		assert.ok(!rejected.some((event) => event.type === "extension_ui_request" && event.method === "select"));
	} finally {
		await client.close();
	}
	const json = await run(...baseArgs, "--mode", "json", "--no-session", "QUESTION_FIXTURE");
	const events = json.split("\n").map((line) => JSON.parse(line));
	assert.match(toolResult(events, "pstack_question").text, /No interactive UI/);
	assert.ok(!events.some(({ type }) => type === "extension_ui_request"));
});

test("P5/P6: worker isolation, models, parent gates, read-only tools, concurrency, and failures", {
	timeout: 60_000,
}, async () => {
	const client = rpc();
	try {
		await client.prompt("PARENT_ONLY_HISTORY");
		const success = toolResult(await client.prompt("DELEGATE_OK"), "pstack_delegate");
		assert.equal(success.isError, false);
		assert.match(success.text, /ALLOWED_FILE/);
		const worker = endpoint.requests.find(({ user, afterTool }) => user.includes("worker-fixture:ok") && !afterTool);
		assert.equal(worker.body.model, "worker");
		assert.equal(worker.body.reasoning_effort, "high");
		assert.match(worker.system, /# Poteto subagent/);
		assert.match(worker.user + worker.system, /worker\.md/);
		assert.doesNotMatch(JSON.stringify(worker.body.messages), /PARENT_ONLY_HISTORY/);
		assert.equal(endpoint.requests.at(-1).body.model, "parent");
		const blocked = toolResult(await client.prompt("DELEGATE_BLOCKED"), "pstack_delegate");
		assert.match(blocked.text, /DENIED_BY_PARENT/);
		assert.doesNotMatch(blocked.text, /BLOCKED_FILE_CONTENT/);
		const explore = toolResult(await client.prompt("DELEGATE_EXPLORE"), "pstack_delegate");
		assert.equal(explore.isError, false);
		assert.match(explore.text, /ALLOWED_FILE/);
		const scout = endpoint.requests.find(({ user, afterTool }) => user.includes("worker-fixture:grep") && !afterTool);
		assert.deepEqual([...scout.tools].sort(), ["find", "grep", "ls", "read"]);
		assert.equal(scout.body.model, "parent");
		const beforeInvalid = endpoint.requests.length;
		const invalid = await client.prompt("DELEGATE_BAD_INPUT");
		const errors = invalid.filter(
			(event) => event.type === "tool_execution_end" && event.toolName === "pstack_delegate",
		);
		assert.equal(errors.length, 3);
		assert.ok(errors.every(({ isError }) => isError));
		assert.equal(
			endpoint.requests.slice(beforeInvalid).filter(({ user }) => user.includes("worker-fixture:unused")).length,
			0,
		);
		assert.equal(toolResult(await client.prompt("DELEGATE_ERROR"), "pstack_delegate").isError, true);
		const concurrent = (await client.prompt("DELEGATE_PARALLEL")).filter(
			(event) => event.type === "tool_execution_end" && event.toolName === "pstack_delegate",
		);
		assert.deepEqual(
			concurrent
				.map(({ result }) => textOf(result.content))
				.sort()
				.map((text) => /parallel-[12]/.exec(text)?.[0]),
			["parallel-1", "parallel-2"],
		);
		workspace.abortStarted = deferred();
		workspace.abortClosed = deferred();
		const running = client.prompt("DELEGATE_ABORT");
		await Promise.race([
			workspace.abortStarted.promise,
			running.then(() => {
				throw new Error("The delegate ended before starting its provider request.");
			}),
		]);
		await client.command("abort");
		await Promise.all([running, workspace.abortClosed.promise]);
		assert.equal(toolResult(await client.prompt("DELEGATE_OK"), "pstack_delegate").isError, false);
	} finally {
		await client.close();
	}
	const scoped = rpc(["--no-session", "--models", "fixture/parent"]);
	try {
		const result = toolResult(await scoped.prompt("DELEGATE_OK"), "pstack_delegate");
		assert.equal(result.isError, true);
		assert.match(result.text, /outside the session model scope/);
	} finally {
		await scoped.close();
	}
});

test("P6: available model catalog and persistent rule are visible without switching parent model", {
	timeout: 60_000,
}, async () => {
	const result = await run(...baseArgs, "--print", "--no-session", "LIST_MODELS");
	assert.match(result, /fixture\/worker:.*high/);
	assert.match(result, /fixture\/parent: off/);
	const path = join(workspace.agent, "pstack-models.md");
	assert.ok(result.includes(path));
	const client = rpc();
	await writeFile(path, "# defaults: 3\n# budget: medium (high)\nfeature, refactoring: fixture/worker high\n");
	try {
		assert.equal(await run(...baseArgs, "--print", "--no-session", "RULE_FIXTURE"), "FIXTURE_OK");
		await client.prompt("RULE_FIXTURE");
		assert.match(endpoint.requests.at(-1).system, /feature, refactoring: fixture\/worker high/);
		assert.equal(endpoint.requests.at(-1).body.model, "parent");
		await writeFile(path, "UNTRUSTED_RULE_PAYLOAD\n");
		await client.prompt("BAD_RULE_FIXTURE");
		assert.match(endpoint.requests.at(-1).system, /configuration could not be read or is invalid/);
		assert.doesNotMatch(
			endpoint.requests.at(-1).system,
			/UNTRUSTED_RULE_PAYLOAD|feature, refactoring: fixture\/worker high/,
		);
		await rm(path);
		await client.prompt("MISSING_RULE_FIXTURE");
		assert.doesNotMatch(endpoint.requests.at(-1).system, /pstack_models|could not be read/);
	} finally {
		await client.close();
		await rm(path, { force: true });
	}
});

test("P7: transcript location, resume and ephemeral sessions", { timeout: 60_000 }, async () => {
	const path = join(workspace.cwd, "fixture-session.jsonl");
	await run(...baseArgs, "--print", "--session", path, "PERSISTED_FIXTURE");
	const jsonl = (await readFile(path, "utf8"))
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
	assert.equal(jsonl[0].cwd, workspace.cwd);
	assert.ok(jsonl.some((entry) => textOf(entry.message?.content) === "PERSISTED_FIXTURE"));
	const located = await run(...baseArgs, "--print", "--session", path, "SESSION_FILE");
	assert.ok(located.includes(path));
	assert.ok(endpoint.requests.at(-1).body.messages.some(({ content }) => textOf(content) === "PERSISTED_FIXTURE"));
	assert.match(await run(...baseArgs, "--print", "--no-session", "SESSION_FILE"), /no transcript file/i);
});
