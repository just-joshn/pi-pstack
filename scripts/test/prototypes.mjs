import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";

const root = await mkdtemp(join(tmpdir(), "pstack-probe-"));
const pi = resolve(import.meta.dirname, "../../node_modules/.bin/pi");
const requests = [];
const server = createServer(async (req, res) => {
	let raw = "";
	for await (const part of req) raw += part;
	const request = JSON.parse(raw);
	requests.push(request);
	const userContent = request.messages.filter((message) => message.role === "user").at(-1)?.content;
	const user = typeof userContent === "string" ? userContent : userContent?.map(({ text }) => text).join("");
	const tools = request.tools?.map(({ function: f }) => f.name) ?? [];
	const afterResult = request.messages.at(-1)?.role === "tool";
	const call =
		!afterResult && user === "START"
			? ["prototype_delegate", { task: "WORKER" }]
			: !afterResult && user === "WORKER" && tools.includes("read")
				? ["read", { path: "gate-fixture.txt" }]
				: null;
	res.writeHead(200, { "content-type": "text/event-stream" });
	for (const [delta, finish_reason] of [
		[
			call
				? {
						role: "assistant",
						tool_calls: [
							{
								index: 0,
								id: "call_fixture",
								type: "function",
								function: { name: call[0], arguments: JSON.stringify(call[1]) },
							},
						],
					}
				: { role: "assistant", content: afterResult ? request.messages.at(-1).content : "FIXTURE_OK" },
			null,
		],
		[{}, call ? "tool_calls" : "stop"],
	]) {
		res.write(
			`data: ${JSON.stringify({ id: "fixture", object: "chat.completion.chunk", model: request.model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`,
		);
	}
	res.end("data: [DONE]\n\n");
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
const cwd = join(root, "project");
await mkdir(cwd);
await writeFile(join(cwd, "gate-fixture.txt"), "READ_BYPASSED_GATE");

async function fixture(variant) {
	const pkg = join(root, variant);
	const home = join(root, `home-${variant}`);
	const agent = join(home, "agent");
	await mkdir(agent, { recursive: true });
	await mkdir(join(pkg, "fixtures/probe"), { recursive: true });
	const body = "# Probe\n\nHIDDEN_FIXTURE_BODY\n";
	await writeFile(
		join(pkg, "fixtures/probe/SKILL.md"),
		`---\nname: probe\ndescription: Hidden probe fixture.\ndisable-model-invocation: true\n---\n${body}`,
	);
	await writeFile(join(pkg, "alias.md"), `${body}\n$ARGUMENTS\n`);
	await writeFile(
		join(pkg, "index.ts"),
		`
import { Agent } from "@earendil-works/pi-agent-core";
import { Type } from "typebox";
import { fileURLToPath } from "node:url";
export default function (pi) {
   ${variant === "event" ? 'pi.on("resources_discover", () => ({ skillPaths: [fileURLToPath(new URL("./fixtures/", import.meta.url))] }));' : ""}
   pi.on("tool_call", (event) => event.toolName === "read" ? { block: true, reason: "PARENT_GATE" } : undefined);
   pi.registerTool({
      name: "prototype_delegate", label: "Delegate", description: "Isolated worker prototype",
      parameters: Type.Object({task: Type.String()}),
      async execute(_id, {task}, signal, _update, ctx) {
         const child = new Agent({
            initialState: {
               model: ctx.modelRegistry.find("fixture", "worker"),
               systemPrompt: "CHILD_SCOPE",
               thinkingLevel: "high",
               tools: ctx.tools.filter(({name}) => name === "read").map(tool => ({...tool, execute: async (_id, args, signal) => {
                  const outcome = await ctx.executeTool(tool.name, args, { signal });
                  if (outcome.isError) throw new Error(outcome.result.content[0].text);
                  return outcome.result;
               }})),
            },
            streamFn: ctx.modelRegistry.streamSimple.bind(ctx.modelRegistry)
         });
         const abort = () => child.abort();
         signal?.addEventListener("abort", abort, {once: true});
         try {
            await child.prompt(task);
            const last = child.state.messages.at(-1);
            return {content: last.content, details: {}};
         } finally { signal?.removeEventListener("abort", abort); }
      }
   });
}
`,
	);
	await writeFile(
		join(pkg, "package.json"),
		JSON.stringify({
			name: `probe-${variant}`,
			version: "0.0.0",
			type: "module",
			pi: {
				extensions: ["./index.ts"],
				...(variant === "manifest" && { skills: ["./fixtures"] }),
				prompts: ["./alias.md"],
			},
		}),
	);
	await writeFile(
		join(agent, "settings.json"),
		JSON.stringify({ enableAnalytics: false, hideThinkingBlock: true, retry: { enabled: false } }),
	);
	await writeFile(
		join(agent, "models.json"),
		JSON.stringify({
			providers: {
				fixture: {
					api: "openai-completions",
					apiKey: "fixture-not-a-secret",
					baseUrl,
					compat: { supportsReasoningEffort: true, thinkingFormat: "openai" },
					models: [{ id: "parent" }, { id: "worker", reasoning: true }],
				},
			},
		}),
	);
	return { env: { PATH: process.env.PATH, HOME: home, PI_CODING_AGENT_DIR: agent, TERM: "dumb" }, pkg, agent };
}

async function run(env, ...args) {
	const proc = spawn(pi, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
	let out = "";
	proc.stdout.on("data", (chunk) => (out += chunk));
	proc.stderr.on("data", (chunk) => (out += chunk));
	const [code] = await once(proc, "close");
	if (code !== 0) throw new Error(out);
	return out.trim();
}

async function commands(env) {
	const proc = spawn(pi, ["--offline", "--mode", "rpc", "--model", "fixture/parent", "--no-session"], { cwd, env });
	const lines = createInterface({ input: proc.stdout });
	proc.stderr.pipe(process.stderr);
	proc.stdin.write('{"id":"list","type":"get_commands"}\n');
	try {
		for await (const line of lines) {
			const result = JSON.parse(line);
			if (result.id === "list") return result.data.commands.map(({ name }) => name);
		}
	} finally {
		proc.stdin.end();
		await once(proc, "close");
	}
}

try {
	for (const variant of ["manifest", "event"]) {
		const { env, pkg, agent } = await fixture(variant);
		await run(env, "install", pkg);
		console.log(variant, "commands:", await commands(env));
		for (const input of ["/skill:probe ARG_TOKEN", "/alias ARG_TOKEN"]) {
			await run(env, "--offline", "--print", "--no-session", "--model", "fixture/parent", input);
			console.log(variant, input, "request:", JSON.stringify(requests.at(-1).messages.at(-1).content));
		}
		await writeFile(
			join(agent, "settings.json"),
			JSON.stringify({ packages: [{ source: pkg, skills: [] }], retry: { enabled: false } }),
		);
		console.log(variant, "filtered commands:", await commands(env));
		if (variant === "manifest") {
			console.log(
				"agent core:",
				await run(env, "--offline", "--print", "--no-session", "--model", "fixture/parent", "START"),
			);
			for (const request of requests.filter(({ model }) => model === "worker")) {
				console.log(
					"agent core worker:",
					request.model,
					request.reasoning_effort,
					JSON.stringify(request.messages).includes("CHILD_SCOPE"),
					request.messages.at(-1).content,
				);
			}
			console.log(
				"CLI:",
				await run(
					env,
					"--offline",
					"--print",
					"--no-session",
					"--no-extensions",
					"--tools",
					"read",
					"--model",
					"fixture/worker",
					"--thinking",
					"high",
					"--append-system-prompt",
					"CHILD_SCOPE",
					"WORKER",
				),
			);
			console.log(
				"CLI worker:",
				requests.at(-1).model,
				requests.at(-1).reasoning_effort,
				requests.at(-1).messages.at(-1).content,
			);
		}
	}
} finally {
	server.closeAllConnections();
	server.close();
	await rm(root, { recursive: true, force: true });
}
