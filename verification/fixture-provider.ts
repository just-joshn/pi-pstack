import { access, watch, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
	type FauxResponseFactory,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
	getCurrentSystemPrompt,
	getCurrentTools,
} from "@earendil-works/pi-ai";
import { type ExtensionAPI, getAgentDir } from "@earendil-works/pi-coding-agent";

async function rendezvous(file: string, signal?: AbortSignal) {
	const dir = getAgentDir();
	const controller = new AbortController();
	const sources = [controller.signal, AbortSignal.timeout(15_000), ...(signal ? [signal] : [])];
	const changed = watch(dir, { signal: AbortSignal.any(sources) });
	try {
		const first = changed.next();
		void first.catch(() => {});
		if (
			await access(join(dir, file)).then(
				() => true,
				() => false,
			)
		) {
			return;
		}
		if ((await first).value?.filename === file) return;
		for await (const change of changed) if (change.filename === file) return;
	} finally {
		controller.abort();
		await changed.return?.();
	}
}

const scripted: FauxResponseFactory = async (context, options, _state, model) => {
	const messages = context.messages;
	const firstPrompt = messages.find((message) => message.role === "user");
	const latestPrompt = messages.findLast((message) => message.role === "user");
	const conversation = JSON.stringify(messages);
	const raw = JSON.stringify(firstPrompt?.content);
	const input =
		typeof latestPrompt?.content === "string"
			? latestPrompt.content
			: latestPrompt?.content.find((part) => part.type === "text")?.text;
	const last = messages.at(-1);
	const tools = getCurrentTools(messages).map((tool) => tool.name);
	if (raw.startsWith('"Task:') || raw.includes("Task:\\nRead ")) {
		const identity = `${model.provider}/${model.id}:${options?.reasoning}`;
		if (raw.includes("unexpected router dispatch"))
			await writeFile(join(getAgentDir(), "unexpected-router-dispatch"), "");
		if (raw.includes("cancel me")) {
			await writeFile(join(getAgentDir(), "cancel-started"), "");
			await rendezvous("never-release", options?.signal);
			return fauxAssistantMessage("Unexpected release");
		}
		if (raw.includes("long output")) {
			return fauxAssistantMessage(`\u001b[31m${"child output\n".repeat(4000)}`);
		}
		if (raw.includes("provider failure")) {
			return fauxAssistantMessage([], { stopReason: "error", errorMessage: "Synthetic fixture failure" });
		}
		if (raw.includes("review sample")) {
			if (
				!getCurrentSystemPrompt(messages).includes("# Comment Sicko") ||
				tools.includes("write") ||
				tools.includes("pstack_delegate")
			) {
				return fauxAssistantMessage("MISSING REVIEW ROLE");
			}
			await writeFile(join(getAgentDir(), "review-started"), "");
			await rendezvous("release-review", options?.signal);
			return fauxAssistantMessage(`Yes... Ha ha ha... Yes! ${identity}`);
		}
		if (raw.includes("profile check")) {
			const system = getCurrentSystemPrompt(messages);
			const profile = system.includes("# Poteto subagent") ? "poteto" : "general";
			if (!raw.includes("solo")) {
				await writeFile(join(getAgentDir(), `profile-${profile}`), "");
				await rendezvous(profile === "poteto" ? "profile-general" : "profile-poteto", options?.signal);
			}
			return fauxAssistantMessage(
				`${profile} ${identity} write:${tools.includes("write")} nested:${tools.includes("pstack_delegate")}`,
			);
		}
		if (last?.role === "toolResult") return fauxAssistantMessage(`${identity} ${JSON.stringify(last.content)}`);
		return fauxAssistantMessage(fauxToolCall("read", { path: "marker.txt" }));
	}
	if (raw.includes("review sample") && conversation.includes("Yes... Ha ha ha... Yes!")) {
		return fauxAssistantMessage("Review received.");
	}
	if (last?.role === "toolResult") {
		const result = JSON.stringify(last.content);
		if (raw.includes("review sample") && result.includes("started")) {
			await rendezvous("review-started", options?.signal);
			await writeFile(join(getAgentDir(), "parent-continued"), "");
			await writeFile(join(getAgentDir(), "release-review"), "");
			return fauxAssistantMessage("Parent continued while reviewer was blocked.");
		}
		return fauxAssistantMessage(result);
	}
	if (raw.includes("review sample")) {
		if (!conversation.includes("Spawn Comment Sicko") || !conversation.includes("no-comments")) {
			return fauxAssistantMessage("MISSING INSTALLED SKILL");
		}
		return fauxAssistantMessage(
			fauxToolCall("pstack_delegate", {
				agent: "comment-sicko",
				task: "review sample",
				model: "fixture-google/gemini-probe",
				thinking: "medium",
				background: true,
			}),
		);
	}
	if (raw.includes("list models")) return fauxAssistantMessage(fauxToolCall("pstack_models", { query: "gemini" }));
	if (input === "list workers") return fauxAssistantMessage(fauxToolCall("pstack_workers", {}));
	if (input === "ask fixture") {
		return fauxAssistantMessage(
			fauxToolCall("pstack_ask", { question: "Which option?", options: ["First", "Second"] }),
		);
	}
	if (raw.includes("model rules"))
		return fauxAssistantMessage(
			getCurrentSystemPrompt(messages).includes("fixture role marker") ? "Role rule loaded." : "Missing role rule.",
		);
	if (input?.startsWith("worker-")) return fauxAssistantMessage("Worker status received.");
	const parsed = input ? JSON.parse(input) : {};
	const calls = (Array.isArray(parsed) ? parsed : [parsed]).map((item, index) =>
		fauxToolCall(item.cancel ? "pstack_workers" : "pstack_delegate", item, { id: `call-${index}` }),
	);
	return fauxAssistantMessage(calls);
};

export default function (pi: ExtensionAPI) {
	for (const [provider, ids] of [
		["fixture", ["saved", "active"]],
		["fixture-google", ["gemini-probe"]],
	] as const) {
		const fixture = fauxProvider({ provider, api: provider, models: ids.map((id) => ({ id, reasoning: true })) });
		fixture.setResponses(Array.from({ length: 40 }, () => scripted));
		pi.registerProvider(fixture.provider);
	}
	pi.registerVirtualModel({
		provider: "fixture",
		id: "router",
		name: "Fixture router",
		thinkingLevels: ["off", "high"],
		route(_request, ctx) {
			const model = ctx.modelRegistry.find("fixture", "active");
			if (!model) throw new Error("Missing router target");
			return { model, thinkingLevel: "medium" };
		},
	});
}
