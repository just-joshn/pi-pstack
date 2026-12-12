import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Agent } from "@earendil-works/pi-agent-core";
import { clampThinkingLevel, getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import {
	type ExtensionAPI,
	type ExtensionToolContext,
	stripFrontmatter,
	type ToolInfo,
	truncateHead,
} from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";

const MAX_WORKERS = 4;
const MAX_TURNS = 12;
const MAX_TOOL_CALLS = 24;
const TIMEOUT_MS = 180_000;
const MAX_RESPONSE_TOKENS = 4096;
const MAX_STREAM_CHARS = 64 * 1024;
const MAX_TOOL_BYTES = 8 * 1024;
const MAX_REPORT_BYTES = 24 * 1024;
const READ_TOOLS = new Set(["read", "grep", "find", "ls"]);

const parameters = Type.Object(
	{
		role: Type.Union([
			Type.Literal("general-purpose"),
			Type.Literal("explore"),
			Type.Literal("poteto-agent"),
			Type.Literal("comment-sicko"),
		]),
		task: Type.String({
			minLength: 1,
			maxLength: 16_384,
			description: "A self-contained task with local path pointers.",
		}),
		readonly: Type.Optional(Type.Boolean({ description: "Use only active native read, grep, find, and ls tools." })),
		model: Type.Optional(
			Type.String({
				minLength: 1,
				maxLength: 256,
				description: "Exact provider/model-id, auto, or inherit-parent.",
			}),
		),
		thinking: Type.Optional(
			Type.Union([
				Type.Literal("off"),
				Type.Literal("minimal"),
				Type.Literal("low"),
				Type.Literal("medium"),
				Type.Literal("high"),
				Type.Literal("xhigh"),
			]),
		),
	},
	{ additionalProperties: false },
);
type DelegateInput = Static<typeof parameters>;

function selectModel(pi: ExtensionAPI, ctx: ExtensionToolContext, { model: selector, thinking }: DelegateInput) {
	const inherit = selector === undefined || selector === "auto" || selector === "inherit-parent";
	const scoped = ctx.scopedModels.find(({ model }) => `${model.provider}/${model.id}` === selector);
	const model = inherit
		? ctx.model
		: ctx.modelRegistry.getAvailable().find((model) => `${model.provider}/${model.id}` === selector);
	if (!model || (!inherit && ctx.scopedModels.length > 0 && !scoped)) {
		throw new Error(
			"Delegate model is unavailable or outside the session model scope. Use an available provider/model-id.",
		);
	}
	if (thinking !== undefined && !getSupportedThinkingLevels(model).includes(thinking)) {
		throw new Error(`Delegate model ${model.provider}/${model.id} does not support thinking level ${thinking}.`);
	}
	const settings = pi.getSettings();
	const defaultLevel = inherit
		? ctx.thinkingLevel
		: (scoped?.thinkingLevel ??
			settings.modelThinkingLevels?.[`${model.provider}/${model.id}`] ??
			settings.defaultThinkingLevel ??
			ctx.thinkingLevel);
	return { model, thinkingLevel: clampThinkingLevel(model, thinking ?? defaultLevel ?? "off"), settings };
}

function canDelegate(tool: ToolInfo, readonly: boolean): boolean {
	if (
		tool.name.startsWith("pstack_") ||
		tool.name === "codemode" ||
		tool.name === "tool_search" ||
		tool.reachesTools
	) {
		return false;
	}
	return !readonly || (READ_TOOLS.has(tool.name) && tool.sourceInfo.source === "builtin");
}

function boundedText(parts: Iterable<string>, maxBytes: number): string {
	const notice = "\n[Delegate output truncated.]";
	let text = "";
	for (const part of parts) {
		if (text) text += "\n";
		text += part.slice(0, Math.max(0, maxBytes + 1 - text.length));
		if (text.length > maxBytes) break;
	}
	const result = truncateHead(text, { maxBytes: maxBytes - Buffer.byteLength(notice), maxLines: 511 });
	return result.truncated ? result.content + notice : result.content;
}

export function registerDelegate(pi: ExtensionAPI, pstackRoot: string): void {
	const workers = new Set<AbortController>();
	const guide = resolve(pstackRoot, "docs/harness/pi.md");
	const workerRules = resolve(pstackRoot, "skills/poteto-mode/worker.md");
	const potetoSkill = resolve(pstackRoot, "skills/poteto-mode/SKILL.md");

	pi.on("session_shutdown", () => {
		for (const worker of workers) worker.abort("shutdown");
	});
	pi.registerTool({
		name: "pstack_delegate",
		label: "Delegate",
		description:
			"Run a fresh, bounded Pi worker on this session's active tools and wait for its report. Explore is always read-only.",
		parameters,
		exposure: "model-only",
		executionMode: "parallel",
		reachesTools: () => "all",
		async execute(_id, input, signal, _update, ctx) {
			const { role, task } = input;
			if (!task.trim()) throw new Error("Delegate task must not be blank.");
			if (workers.size >= MAX_WORKERS) throw new Error(`At most ${MAX_WORKERS} delegates can run at once.`);
			const { model, thinkingLevel, settings } = selectModel(pi, ctx, input);
			const readonly = input.readonly === true || role === "explore";
			const stop = new AbortController();
			const runSignal = AbortSignal.any([
				stop.signal,
				...(signal ? [signal] : []),
				...(ctx.signal ? [ctx.signal] : []),
			]);
			workers.add(stop);
			const timer = setTimeout(() => stop.abort("timeout"), TIMEOUT_MS);

			try {
				runSignal.throwIfAborted();
				const roleBody =
					role === "poteto-agent" || role === "comment-sicko"
						? stripFrontmatter(
								await readFile(resolve(pstackRoot, "agents", `${role}.md`), {
									encoding: "utf8",
									signal: runSignal,
								}),
							).trim()
						: role === "explore"
							? "Inspect the scoped files without changing them. Report findings with concrete paths."
							: "Complete the delegated task within its stated scope and report what you verified.";
				runSignal.throwIfAborted();

				const systemPrompt = [
					`You are a Pi delegate. Role: ${role}.`,
					`Read the Pi harness guide at ${guide}. Its Pi-specific instructions override other harness conventions.`,
					`The parent working directory is ${ctx.cwd}. You have no separate checkout or session.`,
					"Use only the tools provided. Do not circumvent tool restrictions or parent approvals.",
					roleBody,
					...(role === "poteto-agent"
						? [`Read ${workerRules} before anything else. Read the complete poteto-mode skill at ${potetoSkill}.`]
						: []),
				].join("\n\n");
				const kickoff =
					role === "poteto-agent"
						? `Read ${workerRules} before anything else.\nRead ${potetoSkill} in full.\n\n${task}`
						: task;
				const active = new Set(pi.getActiveTools());
				const permitted = new Set(
					pi
						.getAllTools()
						.filter((tool) => active.has(tool.name) && canDelegate(tool, readonly))
						.map(({ name }) => name),
				);
				let calls = 0;
				let turns = 0;
				let streamChars = 0;
				let toolErrors = 0;
				const child = new Agent({
					initialState: {
						model,
						thinkingLevel,
						systemPrompt,
						tools: ctx.tools
							.filter(({ name }) => permitted.has(name))
							.map(({ name, label, description, parameters }) => ({
								name,
								label,
								description,
								parameters,
								async execute(_childId, args, childSignal) {
									if (++calls > MAX_TOOL_CALLS) throw new Error("Delegate tool call limit reached.");
									const tool = pi.getAllTools().find((tool) => tool.name === name);
									if (!tool || !pi.getActiveTools().includes(name) || !canDelegate(tool, readonly)) {
										throw new Error("This tool is no longer available to the delegate.");
									}
									const outcome = await ctx.executeTool(name, args, { signal: childSignal ?? runSignal });
									const parts = outcome.result.content
										.slice(0, 64)
										.map((block) => (block.type === "text" ? block.text : "[Image omitted by delegate.]"));
									if (outcome.result.content.length > 64) parts.push("[Additional tool output omitted.]");
									return {
										content: [{ type: "text", text: boundedText(parts, MAX_TOOL_BYTES) }],
										details: undefined,
										isError: outcome.isError,
									};
								},
							})),
					},
					toolExecution: "sequential",
					...(settings.thinkingBudgets ? { thinkingBudgets: settings.thinkingBudgets } : {}),
					streamFn: (selected, context, options) =>
						ctx.modelRegistry.streamSimple(selected, context, {
							...options,
							maxTokens: Math.min(MAX_RESPONSE_TOKENS, selected.maxTokens || MAX_RESPONSE_TOKENS),
							maxRetries: 0,
						}),
					finishTurn: () => (++turns >= MAX_TURNS || calls >= MAX_TOOL_CALLS ? { action: "end" } : undefined),
				});
				const unsubscribe = child.subscribe((event) => {
					if (event.type === "turn_start") streamChars = 0;
					if (event.type === "tool_execution_end" && event.isError) toolErrors++;
					if (event.type === "message_update" && "delta" in event.assistantMessageEvent) {
						streamChars += event.assistantMessageEvent.delta.length;
						if (streamChars > MAX_STREAM_CHARS) stop.abort("output");
					}
				});
				const abort = () => child.abort();
				runSignal.addEventListener("abort", abort, { once: true });
				try {
					runSignal.throwIfAborted();
					await child.prompt(kickoff);
				} finally {
					runSignal.removeEventListener("abort", abort);
					unsubscribe();
				}
				if (runSignal.reason !== "shutdown") {
					for (const message of child.state.messages) {
						if (message.role === "assistant" && message.usage.totalTokens > 0) {
							pi.appendUsage({
								kind: "subagent",
								provider: message.provider,
								model: message.model,
								usage: message.usage,
								note: role,
							});
						}
					}
				}
				runSignal.throwIfAborted();
				const reply = child.state.messages.findLast((message) => message.role === "assistant");
				if (!reply || reply.stopReason === "error" || reply.stopReason === "aborted") {
					throw new Error(
						`Delegate request to ${model.provider}/${model.id} failed. Check the provider and model configuration.`,
					);
				}
				if (reply.stopReason === "toolUse" || reply.stopReason === "deferred") {
					throw new Error("Delegate stopped without a final report. Narrow the task or check its active tools.");
				}
				const report = boundedText(
					reply.content.flatMap((block) => (block.type === "text" ? [block.text] : [])),
					MAX_REPORT_BYTES,
				);
				const notices = [
					...(reply.stopReason === "length" ? ["Delegate hit the model output limit."] : []),
					...(toolErrors > 0 ? [`Delegate received ${toolErrors} tool error(s).`] : []),
				];
				return {
					content: [{ type: "text", text: [report || "Delegate returned no text.", ...notices].join("\n\n") }],
					details: {
						role,
						model: `${reply.provider}/${reply.model}`,
						thinking: thinkingLevel,
						readonly,
						turns,
						toolErrors,
					},
					isError: !report || reply.stopReason === "length",
				};
			} catch (error) {
				if (!runSignal.aborted) throw error;
				const reason = runSignal.reason;
				throw new Error(
					reason === "timeout"
						? "Delegate timed out."
						: reason === "output"
							? "Delegate exceeded its response size limit."
							: "Delegate was cancelled.",
				);
			} finally {
				clearTimeout(timer);
				workers.delete(stop);
			}
		},
	});
}
