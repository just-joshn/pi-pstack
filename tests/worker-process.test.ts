import assert from "node:assert/strict";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished, test } from "vitest";

import { runWorkerProcess } from "../src/worker-process.ts";

const event = (value: object) => `${JSON.stringify(value)}\n`;
const final = (text: string, stopReason = "stop") =>
	event({
		type: "message_end",
		message: { role: "assistant", stopReason, content: [{ type: "text", text }] },
	});
const settled = event({ type: "agent_settled", aborted: false });
const run = (script: string, options: Partial<Parameters<typeof runWorkerProcess>[0]> = {}) =>
	runWorkerProcess({
		bin: process.execPath,
		args: ["-e", script],
		cwd: process.cwd(),
		...options,
	});

test("coalesces safe tool and text activity before completion and decodes split UTF-8", async ({ signal }) => {
	const dir = await mkdtemp(join(tmpdir(), "pstack-worker-probe-"));
	onTestFinished(() => rm(dir, { recursive: true, force: true }));
	const release = join(dir, "release");
	const activity = Promise.withResolvers<{ tool: string | null; preview: string }>();
	const first = event({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "café" } });
	const call = event({ type: "tool_execution_start", toolName: "read\u001b[2J", args: { secret: "hidden" } });
	const output = final("résumé 🍠\u2028next") + settled;
	const promise = run(
		`const { existsSync } = require("node:fs");
		process.stdout.write(${JSON.stringify(first + call)});
		const wait = setInterval(() => {
			if (!existsSync(${JSON.stringify(release)})) return;
			clearInterval(wait);
			const bytes = Buffer.from(${JSON.stringify(output)});
			const split = bytes.indexOf(Buffer.from("🍠")) + 1;
			process.stdout.write(bytes.subarray(0, split));
			setTimeout(() => process.stdout.end(bytes.subarray(split)), 20);
		}, 10);`,
		{
			signal,
			onActivity: (value) => {
				if (value.tool) activity.resolve(value);
			},
		},
	);
	try {
		assert.deepEqual(await activity.promise, { tool: "read", preview: "café" });
	} finally {
		await writeFile(release, "");
	}
	const result = await promise;
	assert.equal(result.status, "success");
	assert.equal(result.report, "résumé 🍠\u2028next");
});

test("uses the latest final assistant message after retry", async () => {
	const stream = `${final("failed attempt", "error")}${event({ type: "agent_end", willRetry: true })}${event({ type: "agent_start" })}${final("recovered")}${settled}`;
	const result = await run(`process.stdout.write(${JSON.stringify(stream)});`);
	assert.equal(result.status, "success");
	assert.equal(result.report, "recovered");
});

test("preserves the report on a zero-exit terminal failure", async () => {
	for (const reason of ["error", "length", "aborted"]) {
		const result = await run(`process.stdout.write(${JSON.stringify(final("partial", reason) + settled)});`);
		assert.equal(result.status, "failed");
		assert.equal(result.report, "partial");
	}
});

test("rejects missing settle, malformed, incomplete and oversized records", async () => {
	const startedAgain = event({ type: "agent_start" });
	for (const stream of [final("partial"), final("stale") + startedAgain + settled, "not json\n", '{"type":']) {
		const result = await run(`process.stdout.write(${JSON.stringify(stream)});`);
		assert.equal(result.status, "failed");
	}
	const oversized = await run("process.stdout.write('🍠'.repeat(1024 * 1024 + 1) + '\\n');");
	assert.equal(oversized.status, "failed");
	if (oversized.status === "failed") assert.equal(oversized.reason, "oversized JSON record");
});

test("cancels a child", async () => {
	const controller = new AbortController();
	let start: (() => void) | undefined;
	const ready = new Promise<void>((resolve) => {
		start = resolve;
	});
	const progress = event({ type: "tool_execution_start", toolName: "read" });
	const pending = run(`process.stdout.write(${JSON.stringify(progress)}); setInterval(() => {}, 1000);`, {
		signal: controller.signal,
		onActivity: () => start?.(),
	});
	await ready;
	controller.abort();
	const result = await pending;
	assert.equal(result.status, "stopped");
	if (result.status === "stopped") assert.equal(result.reason, "cancelled");
});

test.skipIf(process.platform === "win32")("escalates cancellation when the child ignores TERM", async () => {
	const controller = new AbortController();
	let start: (() => void) | undefined;
	const ready = new Promise<void>((resolve) => {
		start = resolve;
	});
	const progress = event({ type: "tool_execution_start", toolName: "read" });
	const pending = run(
		`process.on('SIGTERM', () => {}); process.stdout.write(${JSON.stringify(progress)}); setInterval(() => {}, 1000);`,
		{
			signal: controller.signal,
			onActivity: () => start?.(),
		},
	);
	await ready;
	controller.abort();
	assert.equal((await pending).status, "stopped");
});

test("drains inherited pipes when the worker has exited", async () => {
	const stream = final("done") + settled;
	const script = `const { spawn } = require('node:child_process'); spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { stdio: 'inherit' }).unref(); process.stdout.write(${JSON.stringify(stream)});`;
	const result = await run(script);
	assert.equal(result.status, "success");
	assert.equal(result.report, "done");
});

test("does not start a worker with a pre-aborted signal", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pstack-worker-probe-"));
	onTestFinished(() => rm(dir, { recursive: true, force: true }));
	const marker = join(dir, "started");
	const result = await run(`require("node:fs").writeFileSync(${JSON.stringify(marker)}, "started");`, {
		signal: AbortSignal.abort(),
	});
	assert.equal(result.status, "stopped");
	await assert.rejects(access(marker), { code: "ENOENT" });
});

test("bounds retained reports and diagnostics", async () => {
	const output = final("data__") + settled;
	const result = await run(`process.stderr.write("x".repeat(150000));
		process.stdout.write(${JSON.stringify(output)}.replace("data__", "y".repeat(150000)));`);
	assert.equal(result.status, "success");
	assert.match(result.report, /Report truncated.+saved Pi session/);
	assert.ok(result.report.length <= 65536);
	assert.ok(result.diagnostics.length > 0 && result.diagnostics.length <= 16384);
});

test("reports startup failure and deadline", async () => {
	assert.equal((await run("", { bin: "/no/such/worker" })).status, "failed");
	const result = await run("setInterval(() => {}, 1000)", { timeoutMs: 30 });
	assert.equal(result.status, "stopped");
	if (result.status === "stopped") assert.equal(result.reason, "timeout");
});
