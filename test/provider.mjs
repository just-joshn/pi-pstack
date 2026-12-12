import { once } from "node:events";
import { createServer } from "node:http";

export function textOf(content) {
	return typeof content === "string" ? content : (content?.map((block) => block.text ?? "").join("") ?? "");
}

function emit(res, model, delta, finishReason) {
	const event = {
		id: "fixture",
		object: "chat.completion.chunk",
		model,
		choices: [{ index: 0, delta, finish_reason: finishReason }],
	};
	res.write(`data: ${JSON.stringify(event)}\n\n`);
}

export function reply(res, model, text) {
	res.writeHead(200, { "content-type": "text/event-stream" });
	emit(res, model, { role: "assistant", content: text }, null);
	emit(res, model, {}, "stop");
	res.end("data: [DONE]\n\n");
}

export function toolCalls(res, model, ...calls) {
	res.writeHead(200, { "content-type": "text/event-stream" });
	const tool_calls = calls.map(([name, args], index) => ({
		index,
		id: `call_fixture${index}`,
		type: "function",
		function: { name, arguments: JSON.stringify(args) },
	}));
	emit(res, model, { role: "assistant", tool_calls }, null);
	emit(res, model, {}, "tool_calls");
	res.end("data: [DONE]\n\n");
}

export async function provider(dispatch) {
	const requests = [];
	const errors = [];
	const server = createServer(async (req, res) => {
		try {
			if (req.method !== "POST" || req.url !== "/v1/chat/completions")
				throw new Error(`Unexpected request: ${req.url}`);
			const chunks = [];
			for await (const chunk of req) chunks.push(chunk);
			const body = JSON.parse(Buffer.concat(chunks).toString());
			const messages = body.messages;
			const user = textOf(messages.findLast(({ role }) => role === "user")?.content);
			const system = messages
				.filter(({ role }) => role === "system" || role === "developer")
				.map(({ content }) => textOf(content))
				.join("\n");
			const tools = (body.tools ?? []).map((tool) => tool.function.name);
			const last = messages.at(-1);
			const afterTool = last.role === "tool";
			const record = { body, user, system, tools, afterTool, lastText: textOf(last.content) };
			requests.push(record);
			await dispatch(record, res);
		} catch (error) {
			errors.push(error);
			res.destroy();
		}
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	return {
		baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
		requests,
		errors,
		async close() {
			server.closeAllConnections();
			await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
		},
	};
}
