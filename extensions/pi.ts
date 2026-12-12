import { constants } from "node:fs";
import { open, readFile, realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { getSupportedThinkingLevels, StringEnum } from "@earendil-works/pi-ai";
import {
	type ExtensionAPI,
	type ExtensionContext,
	getAgentDir,
	parseFrontmatter,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { type ChildResult, compactText, ROUTER_API, runChild, type Selection } from "../src/pi-child.ts";

const bundle = fileURLToPath(new URL("../bundle/", import.meta.url));
const adapter = join(bundle, "docs/harness/pi.md");
const workerRules = join(bundle, "skills/poteto-mode/worker.md");
const skill = join(bundle, "skills/poteto-mode/SKILL.md");
const agents = ["general-purpose", "explore", "poteto-agent", "comment-sicko"] as const;
const levels = ["off", "minimal", "low", "medium", "high", "xhigh"] as const;
const maxWorkers = 8;
const timeout = 10 * 60 * 1000;
const optionalString = (maxLength: number, description: string) =>
	Type.Optional(Type.String({ minLength: 1, maxLength, description }));
type Outcome = { status: "completed"; child: ChildResult } | { status: "failed" | "cancelled"; error: string };
type Job = {
	abort: AbortController;
	selection: Selection;
	result: Promise<Outcome>;
	outcome?: Outcome;
};

function content(text: string) {
	return { content: [{ type: "text" as const, text: compactText(text) }], details: {} };
}

function modelSelection(ctx: ExtensionContext, model?: string, thinking?: (typeof levels)[number]): Selection {
	if (model === undefined || model === "auto" || model === "inherit-parent") {
		if (thinking !== undefined)
			throw new Error("An inherited model uses the parent's active thinking level. Omit thinking.");
		if (!ctx.model || ctx.thinkingLevel === undefined)
			throw new Error("Select a model and thinking level in the parent Pi session first.");
		return { mode: "inherit", provider: ctx.model.provider, id: ctx.model.id, thinking: ctx.thinkingLevel };
	}
	const split = model.indexOf("/");
	const provider = model.slice(0, split);
	const id = model.slice(split + 1);
	if (split < 1 || !id || /\p{Cc}/u.test(model)) {
		throw new Error(
			"Use an exact provider/model ID from pstack_models. Cursor slugs and fuzzy matches are not accepted.",
		);
	}
	const exact = ctx.modelRegistry.find(provider, id);
	if (!exact || exact.provider !== provider || exact.id !== id || !ctx.modelRegistry.hasConfiguredAuth(exact)) {
		throw new Error(
			"That exact model is unavailable in the parent Pi profile. Choose an available model or explicitly use inherit-parent.",
		);
	}
	if (exact.api === ROUTER_API) {
		throw new Error(
			"Choose a physical model for an exact override. To use the active router, inherit the parent selection.",
		);
	}
	if (thinking !== undefined && !getSupportedThinkingLevels(exact).includes(thinking)) {
		throw new Error("The requested thinking level is unsupported by that model. Check pstack_models.");
	}
	return { mode: "override", provider, id, ...(thinking === undefined ? {} : { thinking }) };
}

async function readRoles() {
	const file = join(getAgentDir(), "pstack-models.md");
	let handle: Awaited<ReturnType<typeof open>>;
	try {
		handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return "";
		return "Pi could not open pstack-models.md. Use a regular file in the active Pi agent directory.";
	}
	try {
		const stat = await handle.stat();
		if (!stat.isFile()) return "pstack-models.md must be a regular file.";
		const buffer = Buffer.alloc(8193);
		const { bytesRead } = await handle.read(buffer);
		if (bytesRead === buffer.length) return "pstack-models.md exceeds the 8 KiB limit.";
		return compactText(buffer.toString("utf8", 0, bytesRead));
	} finally {
		await handle.close();
	}
}

function describe(outcome: Outcome, selection: Selection) {
	if (outcome.status !== "completed") return outcome.error;
	const { model, thinking, text, responseModels } = outcome.child;
	if (responseModels.length !== 1 || responseModels[0] !== model) {
		return compactText(
			`Inherited parent selection ${model}, thinking ${thinking}. Pi reported responses from ${responseModels.join(", ")}. This does not verify model diversity.\n\n${text}`,
		);
	}
	return `${selection.mode === "inherit" ? "Inherited parent model" : "Explicit model"} ${model}, thinking ${thinking}.\n\n${text}`;
}

export default function (pi: ExtensionAPI) {
	const jobs = new Map<string, Job>();
	let active = 0;
	let nextId = 0;

	async function clearJobs() {
		const pending = [...jobs.values()];
		jobs.clear();
		for (const job of pending) job.abort.abort(new Error("Worker cancelled because the parent session changed."));
		await Promise.all(pending.map((job) => job.result));
	}

	pi.on("session_tree", clearJobs);
	pi.on("session_shutdown", clearJobs);
	pi.on("before_agent_start", async (event) => {
		event.systemPromptOptions.promptGuidelines.push(
			`When following a pstack workflow, use Pi's mappings in ${adapter}. Read named skills by path or /skill:name.`,
			`Personal pstack model rule: ${join(getAgentDir(), "pstack-models.md")}.`,
		);
		const roles = await readRoles();
		if (roles && event.systemPromptOptions.sections) event.systemPromptOptions.sections["pstack-models"] = roles;
	});

	pi.registerTool({
		name: "pstack_models",
		label: "pstack models",
		description:
			"List available Pi chat models and their supported thinking levels. Use exact provider/model IDs; provider identity alone does not prove model vendor diversity.",
		parameters: Type.Object(
			{ query: optionalString(160, "Filter exact selectors or display names by substring.") },
			{ additionalProperties: false },
		),
		async execute(_id, { query }, _signal, _update, ctx) {
			const key = query?.toLowerCase() ?? "";
			const models = ctx.modelRegistry
				.getAvailable()
				.filter((model) => `${model.provider}/${model.id} ${model.name}`.toLowerCase().includes(key));
			const activeModel = ctx.model ? `${ctx.model.provider}/${ctx.model.id} (${ctx.thinkingLevel})` : "none";
			const lines = models
				.slice(0, 30)
				.map(
					(model) =>
						`${model.provider}/${model.id} [${getSupportedThinkingLevels(model).join(", ")}]${model.api === ROUTER_API ? " (router)" : ""}`,
				);
			return content(
				[
					`Active parent: ${activeModel}.`,
					...lines,
					...(models.length > 30 ? ["More results are available. Narrow the query."] : []),
					...(models.length === 0 ? ["No available model matches."] : []),
				].join("\n"),
			);
		},
	});

	pi.registerTool({
		name: "pstack_ask",
		label: "pstack question",
		description:
			"Ask the user to choose an option during a pstack workflow. If no dialog is available, ask in ordinary chat.",
		parameters: Type.Object(
			{
				question: Type.String({ minLength: 1, maxLength: 700 }),
				options: Type.Array(Type.String({ minLength: 1, maxLength: 160 }), {
					minItems: 2,
					maxItems: 12,
					uniqueItems: true,
				}),
			},
			{ additionalProperties: false },
		),
		async execute(_id, { question, options }, signal, _update, ctx) {
			if (!ctx.hasUI) return content("No dialog in this mode. Ask the user in ordinary chat.");
			const choice = await ctx.ui.select(
				compactText(question),
				options.map(compactText),
				signal ? { signal } : undefined,
			);
			return content(choice ?? "The user dismissed the question.");
		},
	});

	pi.registerTool({
		name: "pstack_delegate",
		label: "pstack delegate",
		description:
			"Start one fresh local Pi worker. Dispatch peers in parallel tool calls. In TUI/RPC, background returns an ID and delivers completion later. Omit cwd for this workspace or pass an existing worktree of the same repository.",
		parameters: Type.Object(
			{
				agent: StringEnum(agents),
				task: Type.String({ minLength: 1, maxLength: 24000 }),
				model: optionalString(320, "An exact provider/model ID, auto, or inherit-parent. Omission also inherits."),
				thinking: Type.Optional(
					Type.Union(
						levels.map((level) => Type.Literal(level)),
						{ description: "Optional thinking level for an explicit model only." },
					),
				),
				cwd: optionalString(
					4096,
					"Absolute path of an existing linked worktree. Default: parent session's working directory.",
				),
				background: Type.Optional(
					Type.Boolean({
						description: "Return before completion. Default: true in TUI/RPC, false in print/JSON.",
					}),
				),
			},
			{ additionalProperties: false },
		),
		async execute(_id, params, signal, _update, ctx) {
			if (!params.task.trim()) throw new Error("Give the worker a non-empty task.");
			const supportsBackground = ctx.mode === "tui" || ctx.mode === "rpc";
			const background = params.background ?? supportsBackground;
			if (background && !supportsBackground)
				throw new Error("Background delegation needs TUI or RPC. Use background: false.");
			const selection = modelSelection(ctx, params.model, params.thinking);
			const parentCwd = await realpath(ctx.cwd);
			let cwd = parentCwd;
			if (params.cwd !== undefined) {
				if (!isAbsolute(params.cwd)) throw new Error("Pass an absolute path to an existing worktree.");
				cwd = await realpath(params.cwd);
				if (cwd !== parentCwd) {
					const listed = await pi.exec(
						"git",
						["-c", "core.fsmonitor=false", "worktree", "list", "--porcelain", "-z"],
						{
							cwd: parentCwd,
							timeout: 3000,
							maxBuffer: 65536,
							...(signal ? { signal } : {}),
						},
					);
					if (listed.code !== 0 || !listed.stdout.split("\0").includes(`worktree ${cwd}`)) {
						throw new Error(
							"Worker cwd must be the parent workspace or a registered worktree of its Git repository.",
						);
					}
				}
			}
			const parts = [
				"You are a fresh local Pi worker. Stay within the task and requested workspace. Report your result to the parent.",
				`Read ${workerRules} before the task. Use ${adapter} for Pi-specific mappings.`,
			];
			if (params.agent === "poteto-agent" || params.agent === "comment-sicko") {
				const definition = await readFile(join(bundle, "agents", `${params.agent}.md`), "utf8");
				parts.push(parseFrontmatter(definition).body);
			}
			const task = `Read ${workerRules} before anything else.\n${params.agent === "poteto-agent" ? `Poteto Mode skill: ${skill}\n` : ""}\n${params.task}`;
			signal?.throwIfAborted();
			if (active >= maxWorkers) throw new Error("Eight pstack workers are already running. Wait for one to finish.");
			const abort = new AbortController();
			const deadline = AbortSignal.timeout(timeout);
			const workerSignal = AbortSignal.any([abort.signal, deadline, ...(!background && signal ? [signal] : [])]);
			const id = `worker-${++nextId}`;
			const anchor = ctx.sessionManager.getLeafId();
			const readOnly = params.agent === "comment-sicko" ? ["read", "grep"] : ["read", "grep", "find", "ls"];
			const restricted = params.agent === "comment-sicko" || params.agent === "explore";
			const tools = pi
				.getActiveTools()
				.filter(
					(name) =>
						/^\w[\w-]*$/.test(name) &&
						name !== "pstack_delegate" &&
						name !== "pstack_workers" &&
						(!restricted || readOnly.includes(name)),
				);
			const result = runChild(
				{
					cwd,
					trusted: cwd === parentCwd && ctx.isProjectTrusted(),
					tools,
					system: parts.join("\n\n"),
					task,
					selection,
				},
				workerSignal,
			).then<Outcome, Outcome>(
				(child) => ({ status: "completed", child }),
				(error: unknown) => ({
					status: abort.signal.aborted || (!background && signal?.aborted) ? "cancelled" : "failed",
					error: deadline.aborted
						? "Worker exceeded the ten-minute deadline."
						: error instanceof Error
							? compactText(error.message)
							: "Pi worker failed.",
				}),
			);
			const job: Job = { abort, selection, result };
			jobs.set(id, job);
			active++;
			void result.then((outcome) => {
				active--;
				job.outcome = outcome;
				if (!jobs.has(id)) return;
				if (jobs.size > 32) {
					const oldest = [...jobs].find(([key, entry]) => key !== id && entry.outcome);
					if (oldest) jobs.delete(oldest[0]);
				}
				if (
					background &&
					(anchor === null || ctx.sessionManager.getBranch().some((entry) => entry.id === anchor))
				) {
					pi.sendMessage(
						{
							customType: "pstack-worker-done",
							content: `${id} ${outcome.status}.\n${describe(outcome, selection)}`,
							display: true,
						},
						{ triggerTurn: true, deliverAs: "followUp" },
					);
				}
			});
			if (background)
				return content(
					`${id} started in ${cwd}. Selection: ${selection.mode} ${selection.provider}/${selection.id}. Completion will arrive separately.`,
				);
			const outcome = await result;
			if (outcome.status !== "completed") throw new Error(outcome.error);
			return content(`${id} completed.\n${describe(outcome, selection)}`);
		},
	});

	pi.registerTool({
		name: "pstack_workers",
		label: "pstack workers",
		description:
			"List this session's worker statuses, inspect one by ID, or cancel a running worker. Continue independent work rather than polling.",
		parameters: Type.Object(
			{
				id: optionalString(40, "Worker ID returned by pstack_delegate. Omit to list jobs."),
				cancel: Type.Optional(Type.Boolean({ description: "Cancel this worker." })),
			},
			{ additionalProperties: false },
		),
		async execute(_id, { id, cancel }) {
			if (!id) {
				if (cancel) throw new Error("Specify a worker ID to cancel.");
				return content(
					[...jobs].map(([key, job]) => `${key}: ${job.outcome?.status ?? "running"}`).join("\n") || "No workers.",
				);
			}
			const job = jobs.get(id);
			if (!job) throw new Error("Unknown worker ID in this session.");
			if (cancel && !job.outcome) {
				job.abort.abort(new Error("Worker cancelled by the parent."));
				await job.result;
			}
			const outcome = job.outcome;
			return content(outcome ? `${id} ${outcome.status}.\n${describe(outcome, job.selection)}` : `${id} running.`);
		},
	});
}
