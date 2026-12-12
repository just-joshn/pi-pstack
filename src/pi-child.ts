import { spawn } from "node:child_process";
import { readFile, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { getAgentDir, getPackageDir, truncateHead } from "@earendil-works/pi-coding-agent";

export type Selection = {
	provider: string;
	id: string;
} & ({ mode: "inherit"; thinking: ThinkingLevel } | { mode: "override"; thinking?: ThinkingLevel });

export type ChildRequest = {
	cwd: string;
	trusted: boolean;
	tools: readonly string[];
	system: string;
	task: string;
	selection: Selection;
};

export type ChildResult = {
	model: string;
	thinking: string;
	text: string;
	responseModels: string[];
};

const MAX_RECORD = 4 * 1024 * 1024;
const MAX_TURNS = 64;

// The Pi 1.10.0 RPC Model record identifies routing selectors with this API value.
export const ROUTER_API = "pi-virtual";

function object(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? Object.fromEntries(Object.entries(value))
		: undefined;
}

export function compactText(text: string): string {
	const clean = text.replace(/\p{Cc}/gu, (character) => (character === "\n" || character === "\t" ? character : ""));
	const result = truncateHead(clean, { maxBytes: 12_000, maxLines: 250 });
	return result.truncated
		? `${result.content}\n[Output truncated. Ask the worker to put long results in a file.]`
		: clean;
}

async function nodePiEntry(signal: AbortSignal): Promise<string> {
	try {
		const root = await realpath(getPackageDir());
		const manifest = object(JSON.parse(await readFile(join(root, "package.json"), { encoding: "utf8", signal })));
		const entry = object(manifest?.bin)?.pi;
		if (manifest?.name !== "@earendil-works/pi-coding-agent" || typeof entry !== "string") {
			throw new Error("Missing Pi npm binary");
		}
		const cli = await realpath(resolve(root, entry));
		const path = relative(root, cli);
		if (!path || path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path)) {
			throw new Error("Pi executable is outside its package directory");
		}
		return cli;
	} catch (error) {
		signal.throwIfAborted();
		throw new Error("Worker dispatch requires the Node.js Pi package with its declared CLI binary.", {
			cause: error,
		});
	}
}

export async function runChild(request: ChildRequest, signal: AbortSignal): Promise<ChildResult> {
	signal.throwIfAborted();
	const cli = await nodePiEntry(signal);
	signal.throwIfAborted();
	const { selection } = request;
	const args = [
		cli,
		"--mode",
		"rpc",
		"--no-session",
		"--agent-dir",
		getAgentDir(),
		request.trusted ? "--approve" : "--no-approve",
		"--append-system-prompt",
		request.system,
	];
	if (!request.tools.some((name) => name.startsWith("mcp__"))) args.push("--no-mcp");
	if (request.tools.length === 0) args.push("--no-tools");
	else args.push("--tools", request.tools.join(","));
	args.push("--exclude-tools", "pstack_delegate,pstack_workers");
	const child = spawn(process.execPath, args, {
		cwd: request.cwd,
		stdio: ["pipe", "pipe", "ignore"],
		detached: process.platform !== "win32",
	});
	const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
	const stopped = Promise.withResolvers<never>();
	const completion = Promise.withResolvers<void>();
	void stopped.promise.catch(() => {});
	void completion.promise.catch(() => {});
	let nextId = 0;
	let pending:
		| { id: string; command: string; resolve: (data: unknown) => void; reject: (error: Error) => void }
		| undefined;
	let final: { stop: unknown; text: string } | undefined;
	const responseModels = new Set<string>();
	let turns = 0;
	let closing = false;
	let started = false;
	let killTimer: NodeJS.Timeout | undefined;
	const fail = (error: Error) => stopped.reject(error);
	const onAbort = () => fail(new Error(signal.reason instanceof Error ? signal.reason.message : "Worker cancelled."));
	child.on("error", () => fail(new Error("Could not start the Pi worker. Check the Pi executable and workspace.")));
	child.stdin.on("error", () => fail(new Error("Pi worker closed its command stream.")));
	child.once("exit", () => {
		if (!closing) fail(new Error("Pi worker exited before completing the task."));
	});
	signal.addEventListener("abort", onAbort, { once: true });

	function accept(line: string) {
		const record = object(JSON.parse(line));
		if (!record) throw new Error("Invalid Pi RPC record.");
		if (record.type === "response") {
			if (!pending || record.id !== pending.id) return;
			const response = pending;
			pending = undefined;
			if (record.success === true) {
				if (response.command === "prompt") started = object(record.data)?.disposition === "started";
				response.resolve(record.data);
			} else
				response.reject(
					new Error(
						`Child Pi rejected ${response.command} for ${selection.provider}/${selection.id}. Check the child profile's model and credentials.`,
					),
				);
		} else if (started && record.type === "message_end") {
			const message = object(record.message);
			if (message?.role !== "assistant") return;
			if (++turns > MAX_TURNS) throw new Error("Worker reached its 64-turn limit.");
			if (typeof message.provider !== "string" || typeof message.model !== "string") {
				throw new Error("Child Pi did not identify the responding model.");
			}
			responseModels.add(`${message.provider}/${message.model}`);
			const text = Array.isArray(message.content)
				? message.content
						.flatMap((part: unknown) => {
							const block = object(part);
							return block?.type === "text" && typeof block.text === "string" ? [block.text] : [];
						})
						.join("\n")
				: "";
			final = { stop: message.stopReason, text: compactText(text) };
		} else if (started && record.type === "agent_settled") {
			if (record.aborted === true) completion.reject(new Error("Child Pi aborted."));
			else completion.resolve();
		} else if (
			record.type === "extension_ui_request" &&
			typeof record.id === "string" &&
			(record.method === "select" ||
				record.method === "confirm" ||
				record.method === "input" ||
				record.method === "editor")
		) {
			child.stdin.write(`${JSON.stringify({ type: "extension_ui_response", id: record.id, cancelled: true })}\n`);
		}
	}
	const decoder = new StringDecoder("utf8");
	let partial = "";
	child.stdout.on("data", (chunk: Buffer) => {
		if (closing || signal.aborted) return;
		try {
			const lines = (partial + decoder.write(chunk)).split("\n");
			partial = lines.pop() ?? "";
			if (partial.length > MAX_RECORD) throw new Error("Pi worker exceeded the RPC output limit.");
			for (const line of lines) {
				if (line.length > MAX_RECORD) throw new Error("Pi worker exceeded the RPC output limit.");
				if (line.trim()) accept(line);
			}
		} catch (error) {
			fail(
				error instanceof SyntaxError
					? new Error("Pi worker emitted invalid JSON.")
					: error instanceof Error
						? error
						: new Error("Pi worker protocol failed."),
			);
		}
	});

	function rpc(command: string, fields: Record<string, string> = {}) {
		signal.throwIfAborted();
		const id = String(++nextId);
		const reply = new Promise<unknown>((resolve, reject) => {
			pending = { id, command, resolve, reject };
			child.stdin.write(`${JSON.stringify({ type: command, id, ...fields })}\n`);
		});
		return Promise.race([reply, stopped.promise]);
	}

	try {
		const model = object(await rpc("set_model", { provider: selection.provider, modelId: selection.id }));
		if (model?.provider !== selection.provider || model.id !== selection.id) {
			throw new Error("Child Pi did not select the requested model. No task was sent.");
		}
		if (selection.mode === "override" && model.api === ROUTER_API) {
			throw new Error(
				"The child resolved this selector to a router. Choose a physical model for an exact override.",
			);
		}
		if (selection.thinking !== undefined) await rpc("set_thinking_level", { level: selection.thinking });
		const state = object(await rpc("get_state"));
		const thinking = state?.thinkingLevel;
		if (typeof thinking !== "string" || (selection.thinking !== undefined && thinking !== selection.thinking)) {
			throw new Error("Child Pi did not select the requested thinking level. No task was sent.");
		}
		const acknowledgment = object(await rpc("prompt", { message: `Task:\n${request.task}` }));
		if (acknowledgment?.disposition !== "started") throw new Error("Child Pi did not start the task.");
		await Promise.race([completion.promise, stopped.promise]);
		if (final?.stop !== "stop")
			throw new Error("Child Pi did not produce a complete answer. Check its model access or reduce the task.");
		const selector = `${selection.provider}/${selection.id}`;
		if (!responseModels.has(selector) || responseModels.size > 1) {
			const finalState = object(await rpc("get_state"));
			const finalModel = object(finalState?.model);
			if (finalModel?.provider !== selection.provider || finalModel.id !== selection.id) {
				throw new Error("Child Pi changed the selection during the run. The result was discarded.");
			}
			if (selection.mode === "override") {
				throw new Error(
					"The selector remained selected, but Pi reported a different response model. No exact override was verified.",
				);
			}
		}
		return { model: selector, thinking, text: final.text, responseModels: [...responseModels] };
	} finally {
		closing = true;
		signal.removeEventListener("abort", onAbort);
		if (child.exitCode === null && child.signalCode === null) {
			child.stdin.end(`${JSON.stringify({ type: "abort" })}\n`);
		}
		const drained = new Promise<void>((resolve) => {
			killTimer = setTimeout(() => {
				if (child.exitCode === null && child.signalCode === null) {
					try {
						if (child.pid && process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
						else child.kill("SIGKILL");
					} catch {
						child.kill("SIGKILL");
					}
				}
				child.stdin.destroy();
				child.stdout.destroy();
				resolve();
			}, 1500);
		});
		await Promise.race([closed, drained]);
		clearTimeout(killTimer);
	}
}
