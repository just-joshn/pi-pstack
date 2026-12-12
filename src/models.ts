import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { type ExtensionAPI, getAgentDir } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const MAX_RULE_BYTES = 8192;
const ROLES = new Set([
	"feature, refactoring",
	"bug-fix",
	"perf-issue",
	"hillclimb",
	"judgment and prose",
	"arena runners",
	"arena cross-judge pool",
	"swarm workers",
	"interrogate reviewers",
]);
const SELECTOR = /^(?:inherit-parent|auto|[\w.-]+\/[\w./:@+-]+ (?:off|minimal|low|medium|high|xhigh))$/;

async function readModelRule(path: string) {
	const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(
		(error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") return undefined;
			throw error;
		},
	);
	if (!file) return "";
	try {
		const stat = await file.stat();
		if (!stat.isFile() || stat.size > MAX_RULE_BYTES)
			throw new Error("Expected a regular file of at most 8192 bytes.");
		const buffer = Buffer.alloc(MAX_RULE_BYTES + 1);
		const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
		if (bytesRead !== stat.size) throw new Error("The file changed while it was being read.");
		const lines = buffer.toString("utf8", 0, bytesRead).split(/\r?\n/);
		const roles = new Map<string, string>();
		const headers: string[] = [];
		for (const line of lines) {
			const text = line.trim();
			if (!text || text.startsWith("#")) {
				if (/^# (?:defaults: 3|budget: (?:large|medium|small) \((?:xhigh|high|medium)\))$/.test(text))
					headers.push(text);
				continue;
			}
			const pair = /^([^:]+): (.+)$/.exec(text);
			const role = pair?.[1];
			const value = pair?.[2];
			if (
				!role ||
				!value ||
				!ROLES.has(role) ||
				roles.has(role) ||
				!value.split(", ").every((entry) => SELECTOR.test(entry))
			) {
				throw new Error("Expected one line per known role with valid model selectors.");
			}
			roles.set(role, value);
		}
		return [...headers, ...Array.from(roles, ([role, value]) => `${role}: ${value}`)].join("\n");
	} finally {
		await file.close();
	}
}

export function registerModels(pi: ExtensionAPI) {
	const path = join(getAgentDir(), "pstack-models.md");
	pi.on("before_agent_start", async (event) => {
		const rule = await readModelRule(path).catch(() => undefined);
		if (rule === "") return;
		event.systemPromptOptions.sections ??= {};
		event.systemPromptOptions.sections.pstack_models = rule
			? `For pstack workflows, use this role configuration. Verify each selected model and level before delegation.\n${rule}`
			: `pstack model configuration could not be read or is invalid. Use defaults and tell the user to check ${JSON.stringify(path)}.`;
	});

	pi.registerTool({
		name: "pstack_models",
		label: "List worker models",
		description:
			"List available Pi worker models, supported thinking levels up to xhigh, and the path to the pstack model rule.",
		parameters: Type.Object(
			{
				filter: Type.Optional(
					Type.String({ maxLength: 120, description: "Case-insensitive substring of provider/model-id." }),
				),
			},
			{ additionalProperties: false },
		),
		async execute(_id, { filter }, signal, _update, ctx) {
			signal?.throwIfAborted();
			const models = ctx.scopedModels.length
				? ctx.scopedModels.map(({ model }) => model)
				: ctx.modelRegistry.getAvailable();
			const search = filter?.toLowerCase() ?? "";
			const matching = models.filter((model) => `${model.provider}/${model.id}`.toLowerCase().includes(search));
			const lines = matching.slice(0, 50).map((model) => {
				const levels = getSupportedThinkingLevels(model).filter((level) => level !== "max");
				return `${model.provider}/${model.id}: ${levels.join(", ")}`;
			});
			const more =
				matching.length > lines.length
					? `\n${matching.length - lines.length} more. Use filter to narrow the list.`
					: "";
			const text = `Model rule: ${path}\n${lines.join("\n") || "No matching models."}${more}`;
			return { content: [{ type: "text", text }], details: { path } };
		},
	});
}
