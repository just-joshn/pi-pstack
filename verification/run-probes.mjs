import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { RpcClient } from "@earendil-works/pi-coding-agent";

const cli = fileURLToPath(new URL("../node_modules/.bin/pi", import.meta.url));
const root = await mkdtemp(join(tmpdir(), "pstack-pi-probe-"));
const profile = join(root, "profile");
const workspace = join(root, "workspace");
const originalCwd = process.cwd();
const flags = ["--offline", "--agent-dir", profile, "--no-session", "--no-approve"];

async function child(cwd, args, observe) {
	const client = new RpcClient({ cliPath: cli, cwd, args: [...flags, ...args] });
	try {
		await client.start();
		await observe(client);
	} finally {
		await client.stop();
	}
}

function wait(resolveFromEvent) {
	const gate = Promise.withResolvers();
	const signal = AbortSignal.timeout(8_000);
	const timeout = () => gate.reject(new Error("Probe event was not observed."));
	signal.addEventListener("abort", timeout, { once: true });
	const promise = gate.promise.finally(() => signal.removeEventListener("abort", timeout));
	void promise.catch(() => {});
	return {
		promise,
		observe(event) {
			const value = resolveFromEvent(event);
			if (value !== undefined) gate.resolve(value);
		},
	};
}

try {
	for (const key of Object.keys(process.env)) if (key !== "PATH") delete process.env[key];
	process.env.HOME = root;
	process.env.XDG_CONFIG_HOME = root;
	await mkdir(workspace);
	await mkdir(join(profile, "extensions"), { recursive: true });
	await copyFile(new URL("probe-extension.ts", import.meta.url), join(profile, "extensions", "probe.ts"));
	await writeFile(join(root, "marker.txt"), "process marker");
	await writeFile(join(workspace, "marker.txt"), "workspace marker");
	await writeFile(
		join(profile, "settings.json"),
		JSON.stringify({
			defaultProvider: "fixture",
			defaultModel: "saved",
			defaultThinkingLevel: "low",
		}),
	);
	process.chdir(root);

	for (const [label, cwd, provider, id, thinking, expected] of [
		["omitted working directory", undefined, "fixture", "saved", "low", /fixture\/saved:low.*process marker/],
		["explicit workspace", workspace, "fixture", "saved", "low", /fixture\/saved:low.*workspace marker/],
		["explicit active parent", workspace, "fixture", "active", "high", /fixture\/active:high.*workspace marker/],
		[
			"explicit non-Claude selector",
			workspace,
			"fixture-google",
			"gemini-probe",
			"medium",
			/fixture-google\/gemini-probe:medium/,
		],
	]) {
		await child(cwd, [], async (client) => {
			await client.setModel(provider, id);
			await client.setThinkingLevel(thinking);
			await client.promptAndWait("Read the fixture marker.", undefined, 8_000);
			const answer = await client.getLastAssistantText();
			assert.match(answer, expected);
			console.log(`${label}: ${answer}`);
		});
	}
	await child(workspace, [], async (client) => {
		const state = await client.getState();
		assert.ok(state.model === undefined || state.model === null || state.model.id === "saved");
		console.log(`omitted model: ${state.model?.id ?? "no active model"}, thinking ${state.thinkingLevel}`);
		await assert.rejects(client.setModel("fixture-google", "gemini-prob"), /Model not found/);
		console.log("exact set_model rejected gemini-prob");
	});
	await child(workspace, ["--model", "fixture-google/gemini-prob"], async (client) => {
		assert.equal((await client.getState()).model?.id, "gemini-probe");
		console.log("fuzzy --model selected gemini-probe for gemini-prob");
	});

	for (const variant of ["awaited", "detached"]) {
		await child(workspace, [], async (client) => {
			await client.setModel("fixture", "active");
			const entered = wait((event) => (event.type === "tool_execution_start" ? true : undefined));
			const first = wait((event) => {
				if (event.type !== "message_end" || event.message.role !== "assistant") return undefined;
				return event.message.content.find((part) => part.type === "text")?.text;
			});
			const completion =
				variant === "awaited"
					? undefined
					: wait((event) =>
							event.type === "message_end" &&
							event.message.role === "assistant" &&
							event.message.content.some(
								(part) => part.type === "text" && part.text === "parent received completion",
							)
								? true
								: undefined,
						);
			const unsubscribe = client.onEvent((event) => {
				entered.observe(event);
				first.observe(event);
				completion?.observe(event);
			});
			try {
				await client.prompt(variant);
				await entered.promise;
				if (variant === "detached") {
					assert.match(await first.promise, /worker started/);
					await client.getState();
					console.log("detached parent answered before release");
				} else {
					assert.equal((await client.getState()).isStreaming, true);
					console.log("awaited parent was still busy at release");
				}
				await client.prompt("/release-probe");
				if (completion) {
					await completion.promise;
					console.log("detached parent received a later completion");
				} else {
					assert.match(await first.promise, /worker finished/);
					console.log("awaited parent answered after release");
				}
			} finally {
				unsubscribe();
			}
		});
	}
} finally {
	process.chdir(originalCwd);
	await rm(root, { recursive: true, force: true });
}
