import { type FauxResponseFactory, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export default function (pi: ExtensionAPI) {
	const gate = Promise.withResolvers<void>();
	const respond: FauxResponseFactory = (context, options, _state, model) => {
		const first = context.messages.find((message) => message.role === "user");
		const input = JSON.stringify(first?.content);
		if (input.includes("awaited") || input.includes("detached")) {
			const last = context.messages.at(-1);
			if (last?.role === "toolResult") return fauxAssistantMessage(JSON.stringify(last.content));
			if (context.messages.some((message) => message.role === "toolResult")) {
				return fauxAssistantMessage("parent received completion");
			}
			return fauxAssistantMessage(fauxToolCall("probe", { background: input.includes("detached") }));
		}
		const result = context.messages.find((message) => message.role === "toolResult");
		return result?.role === "toolResult"
			? fauxAssistantMessage(
					`${model.provider}/${model.id}:${options?.reasoning}: ${JSON.stringify(result.content)}`,
				)
			: fauxAssistantMessage(fauxToolCall("read", { path: "marker.txt" }));
	};
	for (const [provider, ids] of [
		["fixture", ["saved", "active"]],
		["fixture-google", ["gemini-probe"]],
	] as const) {
		const fixture = fauxProvider({ provider, api: provider, models: ids.map((id) => ({ id, reasoning: true })) });
		fixture.setResponses(Array.from({ length: 8 }, () => respond));
		pi.registerProvider(fixture.provider);
	}
	pi.registerCommand("release-probe", { handler: async () => gate.resolve() });
	pi.registerTool({
		name: "probe",
		label: "Delegation probe",
		description: "Compare awaiting a worker with queuing its completion.",
		parameters: Type.Object({ background: Type.Boolean() }),
		async execute(_id, { background }) {
			if (!background) await gate.promise;
			else {
				void gate.promise.then(() =>
					pi.sendMessage(
						{ customType: "probe-completion", content: "Worker finished.", display: true },
						{ triggerTurn: true, deliverAs: "followUp" },
					),
				);
			}
			return { content: [{ type: "text", text: background ? "worker started" : "worker finished" }], details: {} };
		},
	});
}
