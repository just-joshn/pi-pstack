import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { registerDelegate } from "./delegate.ts";
import { registerModels } from "./models.ts";

const pstackRoot = fileURLToPath(new URL("../harness/pstack/pi/", import.meta.url));

export default function (pi: ExtensionAPI) {
	registerDelegate(pi, pstackRoot);
	registerModels(pi);

	pi.registerTool({
		name: "pstack_question",
		label: "Ask a question",
		description: "Ask the user to choose one of the given options. In print and JSON mode, ask in your reply.",
		parameters: Type.Object(
			{
				question: Type.String({ minLength: 1, maxLength: 240 }),
				options: Type.Array(Type.String({ minLength: 1, maxLength: 120 }), { minItems: 2, maxItems: 8 }),
			},
			{ additionalProperties: false },
		),
		exposure: "model-only",
		executionMode: "sequential",
		async execute(_id, { question, options }, signal, _update, ctx) {
			const plainText = [question, ...options].every((value) => value.trim() && !/[\p{Cc}\p{Cf}]/u.test(value));
			if (!plainText || new Set(options.map((option) => option.trim())).size !== options.length) {
				throw new Error("Use a single-line question and distinct, nonblank options.");
			}
			signal?.throwIfAborted();
			if (!ctx.hasUI) {
				return {
					content: [
						{ type: "text", text: "No interactive UI. Ask this question and list the options in your reply." },
					],
					details: { status: "unavailable" },
				};
			}
			const answer = await ctx.ui.select(question, options, { ...(signal && { signal }) });
			signal?.throwIfAborted();
			if (answer === undefined) {
				return {
					content: [{ type: "text", text: "The user dismissed the question." }],
					details: { status: "dismissed" },
				};
			}
			if (!options.includes(answer)) {
				throw new Error("The UI returned a value that was not one of the offered options.");
			}
			return {
				content: [{ type: "text", text: `Selected option: ${answer}` }],
				details: { status: "answered", answer },
			};
		},
	});

	pi.registerTool({
		name: "pstack_session",
		label: "Locate this session",
		description:
			"Locate the transcript for the current Pi session without listing other projects or reading any transcript.",
		parameters: Type.Object({}, { additionalProperties: false }),
		async execute(_id, _params, _signal, _update, ctx) {
			const path = ctx.sessionManager.getSessionFile();
			const text = path ? `Current session transcript: ${path}` : "This session has no transcript file.";
			return { content: [{ type: "text", text }], details: { path: path ?? null } };
		},
	});
}
