import { spawn } from "node:child_process";
import { performance } from "node:perf_hooks";
import { StringDecoder } from "node:string_decoder";

import { stripTerminalSequences } from "@earendil-works/pi-tui";

import { piCommand } from "./jobs/pi-command.ts";
import { isRecord } from "./lib/validation.ts";

export interface WorkerActivity {
	tool: string | null;
	preview: string;
}

type WorkerTermination = { status: "stopped"; reason: "cancelled" | "timeout" } | { status: "failed"; reason: string };

export type WorkerRunOutcome = ({ status: "success" } | WorkerTermination) & {
	report: string;
	diagnostics: string;
};

interface WorkerProcessOptions {
	bin: string;
	args: string[];
	cwd: string;
	signal?: AbortSignal | undefined;
	timeoutMs?: number | undefined;
	onActivity?: ((activity: WorkerActivity) => void) | undefined;
}

const RECORD_LIMIT = 4 * 1024 * 1024;
const REPORT_LIMIT = 64 * 1024;
const DIAGNOSTIC_LIMIT = 16 * 1024;
const PREVIEW_LIMIT = 240;
const UPDATE_INTERVAL_MS = 150;
const KILL_DELAY_MS = 1000;

function safePreview(value: string) {
	return stripTerminalSequences(value.slice(-2 * PREVIEW_LIMIT))
		.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ")
		.slice(-PREVIEW_LIMIT);
}

/** Runs one Pi JSON stream. The child and all stream state belong to this invocation. */
export async function runWorkerProcess(options: WorkerProcessOptions): Promise<WorkerRunOutcome> {
	if (options.signal?.aborted) return { status: "stopped", reason: "cancelled", report: "", diagnostics: "" };

	return new Promise((resolve) => {
		let report = "";
		let diagnostics = "";
		let finalReason: string | undefined;
		let runState: "running" | "settled" | "aborted" = "running";
		let termination: WorkerTermination | undefined;
		let buffer = "";
		let recordBytes = 0;
		let tool: string | null = null;
		let preview = "";
		let lastUpdate = -Infinity;
		let updateTimer: ReturnType<typeof setTimeout> | undefined;
		let finished = false;
		let killTimer: ReturnType<typeof setTimeout> | undefined;
		let drainTimer: ReturnType<typeof setTimeout> | undefined;
		let deadline: ReturnType<typeof setTimeout> | undefined;
		const stdout = new StringDecoder("utf8");
		const stderr = new StringDecoder("utf8");
		const onActivity = options.onActivity;
		const command = piCommand(options.bin, options.args);
		let child: ReturnType<typeof spawn>;
		try {
			child = spawn(...command, {
				cwd: options.cwd,
				stdio: ["ignore", "pipe", "pipe"],
				detached: process.platform !== "win32",
			});
		} catch {
			resolve({ status: "failed", report, diagnostics, reason: "could not start worker" });
			return;
		}
		const kill = (signal: NodeJS.Signals) => {
			try {
				if (process.platform !== "win32" && child.pid) process.kill(-child.pid, signal);
				else child.kill(signal);
			} catch (error) {
				if (!isRecord(error) || error["code"] !== "ESRCH")
					termination ??= { status: "failed", reason: "could not signal worker" };
			}
		};
		const terminate = (reason: WorkerTermination) => {
			if (termination) return;
			termination = reason;
			kill("SIGTERM");
			killTimer = setTimeout(() => kill("SIGKILL"), KILL_DELAY_MS);
		};
		const protocolError = (reason: string) => terminate({ status: "failed", reason });
		const abort = () => terminate({ status: "stopped", reason: "cancelled" });
		const finish = (code: number | null, signal: NodeJS.Signals | null) => {
			if (finished) return;
			finished = true;
			clearTimeout(deadline);
			clearTimeout(killTimer);
			clearTimeout(drainTimer);
			clearTimeout(updateTimer);
			options.signal?.removeEventListener("abort", abort);
			if (termination || code !== 0 || signal) kill("SIGKILL");

			let reason: string | undefined;
			if (code !== 0 || signal) reason = `worker exited (${signal ?? code})`;
			else if (recordBytes) reason = "incomplete JSON record";
			else if (runState === "aborted" || finalReason === "aborted") reason = "worker aborted";
			else if (runState !== "settled" || !finalReason)
				reason = "worker did not settle with a final assistant message";
			else if (finalReason === "length") reason = "worker reached its output token limit";
			else if (finalReason !== "stop") reason = "worker ended with an error";

			const outcome = termination ?? (reason ? { status: "failed", reason } : { status: "success" });
			resolve({ ...outcome, report, diagnostics: (diagnostics + stderr.end()).slice(-DIAGNOSTIC_LIMIT) });
		};
		const publish = () => {
			updateTimer = undefined;
			if (termination) return;
			lastUpdate = performance.now();
			onActivity?.({ tool, preview });
		};
		const update = () => {
			if (!onActivity || updateTimer || termination) return;
			const wait = UPDATE_INTERVAL_MS - (performance.now() - lastUpdate);
			if (wait <= 0) publish();
			else updateTimer = setTimeout(publish, wait);
		};
		const record = (line: string) => {
			let event: unknown;
			try {
				event = JSON.parse(line);
			} catch {
				protocolError("malformed JSON record");
				return;
			}
			if (!isRecord(event) || typeof event["type"] !== "string") {
				protocolError("invalid JSON record");
				return;
			}
			const message = event["message"];
			if (event["type"] === "agent_start") {
				runState = "running";
				finalReason = undefined;
			}
			if (event["type"] === "agent_settled") {
				if (typeof event["aborted"] !== "boolean") protocolError("invalid agent_settled record");
				else runState = event["aborted"] ? "aborted" : "settled";
			}
			if (onActivity) {
				if (event["type"] === "message_start" && isRecord(message) && message["role"] === "assistant") preview = "";
				if (event["type"] === "tool_execution_start" && typeof event["toolName"] === "string") {
					tool = safePreview(event["toolName"]).slice(0, 80);
					update();
				}
				const delta = event["assistantMessageEvent"];
				if (
					event["type"] === "message_update" &&
					isRecord(delta) &&
					delta["type"] === "text_delta" &&
					typeof delta["delta"] === "string"
				) {
					preview = safePreview(preview + delta["delta"].slice(-2 * PREVIEW_LIMIT));
					update();
				}
			}
			if (event["type"] === "message_end" && isRecord(message) && message["role"] === "assistant") {
				finalReason = typeof message["stopReason"] === "string" ? message["stopReason"] : undefined;
				const content = Array.isArray(message["content"]) ? message["content"] : [];
				const text = content
					.filter(isRecord)
					.filter((part) => part["type"] === "text" && typeof part["text"] === "string")
					.map((part) => String(part["text"]))
					.join("\n");
				const notice = "\n[Report truncated. Read the saved Pi session for the full message.]";
				report = text.length > REPORT_LIMIT ? text.slice(0, REPORT_LIMIT - notice.length) + notice : text;
				if (typeof message["errorMessage"] === "string")
					diagnostics = `${diagnostics}\n${message["errorMessage"]}\n`.slice(-DIAGNOSTIC_LIMIT);
			}
		};
		child.stdout?.on("data", (chunk: Buffer) => {
			for (let offset = 0; offset < chunk.length && termination?.status !== "failed"; ) {
				const newline = chunk.indexOf(0x0a, offset);
				const end = newline === -1 ? chunk.length : newline;
				recordBytes += end - offset;
				if (recordBytes > RECORD_LIMIT) {
					protocolError("oversized JSON record");
					break;
				}
				buffer += stdout.write(chunk.subarray(offset, end));
				if (newline === -1) break;
				const line = (buffer + stdout.end()).replace(/\r$/, "");
				buffer = "";
				recordBytes = 0;
				record(line);
				offset = newline + 1;
			}
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			diagnostics = (diagnostics + stderr.write(chunk)).slice(-DIAGNOSTIC_LIMIT);
		});
		child.on("error", () => {
			termination ??= { status: "failed", reason: "could not start worker; check PSTACK_PI_BIN" };
		});
		child.on("exit", (code, signal) => {
			drainTimer = setTimeout(() => {
				kill("SIGKILL");
				child.stdout?.destroy();
				child.stderr?.destroy();
				finish(code, signal);
			}, KILL_DELAY_MS);
		});
		child.on("close", finish);
		if (options.signal?.aborted) abort();
		else options.signal?.addEventListener("abort", abort, { once: true });
		if (options.timeoutMs !== undefined)
			deadline = setTimeout(() => terminate({ status: "stopped", reason: "timeout" }), options.timeoutMs);
	});
}
