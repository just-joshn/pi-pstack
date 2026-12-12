const guide = "docs/guide/";
const edits = {
	"README.md": [
		[
			/^that's it\. the other skills.*$/m,
			"that's it. the other skills are situational, and the mode skill uses them for you as needed. [`/setup-pstack`](./skills/setup-pstack/SKILL.md) maps the roles to models available in Pi.",
		],
		[/^pick .*so cursor attaches.*$/m, "type the skill command and your task together in a Pi chat."],
		[
			/^1\. matches your task to a \[playbook\].*$/m,
			"1. matches your task to a [playbook](./skills/poteto-mode/playbooks/) and lists its steps in the reply or in a todo tool if one is available.",
		],
		[
			/^to keep \[`\/poteto-mode`\][\s\S]*?(?=^## skills)/m,
			"send ordinary follow-ups in the same session. invoke [`/poteto-mode`](./skills/poteto-mode/SKILL.md) again to reload the skill or route a new task.\n\n",
		],
		[
			/^- `\/create-skill` is a cursor built-in\.[\s\S]*?(?=^## why)/m,
			"- write Pi project skills under `.pi/skills/`. for PR status, use the [babysit playbook](./skills/poteto-mode/playbooks/babysit.md) with a forge CLI.\n\n",
		],
		[/^cursor already has.*?but personally, (.+?) *$/m, "$1"],
		[
			/^models are configurable too\.[\s\S]*?(?=^## automations)/m,
			"models are configurable too. type [`/setup-pstack`](./skills/setup-pstack/SKILL.md) to choose from the available Pi models. pstack reads `pstack-models.md` from the Pi agent directory before each prompt.\n\n",
		],
		[
			/^pstack also ships a dormant[\s\S]*?(?=^## license)/m,
			"the upstream [benny automation pack](./automations/benny) runs on Cursor Automations. this Pi package does not include an automation scheduler.\n\n",
		],
	],
	[`${guide}README.md`]: [
		["Install the plugin and pick your models.", "Install the Pi package and pick your models."],
		[
			"Projects and automations that scale past one agent.",
			"worktree isolation and the limits of unattended work in Pi.",
		],
		["copies the steps into a todo list", "lists the steps"],
	],
	[`${guide}01-setup.md`]: [
		[
			/^In this page[\s\S]*?(?=^## Pick your models)/m,
			`Install the Pi package, pick which models pstack uses, and run your first task.

## Install the package

Use Pi 1.10.0 with Node 22.19.0 or newer. From the Pi adaptor repository root, run:

\`\`\`sh
pi install "$PWD"
pi list
\`\`\`

For a local tarball, follow the [tarball install instructions](../../README.md#install). If Pi is already open, run \`/reload\`. See the [Pi adaptor](../harness/pi.md) for tool and model mappings.

If Pi reports that no models are available, run \`/login\` or follow [Pi's provider setup instructions](https://docs.pi.dev/latest/providers) before choosing pstack models.

`,
		],
		[
			/^(?:\[`\/setup-pstack`\])[\s\S]*?(?=^## Accept the verification offers)/m,
			`[\`/setup-pstack\`](../../skills/setup-pstack/SKILL.md) lists available Pi models, asks for a reasoning budget, and proposes models for each role. Confirm the choices to write \`pstack-models.md\` in your Pi agent directory. The default path is \`~/.pi/agent/pstack-models.md\`; the setup skill uses the path reported by \`pstack_models\`.

The setup skill matches its role defaults against your Pi model catalog. Choose an available model as \`provider/model-id\` and one of its supported thinking levels. If a default is unavailable, you can use \`inherit-parent\`. The \`auto\` alias means the same thing. Both use the parent model and its thinking level.

Rerun setup to change a budget or model. Delete a role's line to use the workflow's verified default, or inherit when there is no verified default. For a panel, each entry gets its own worker.

`,
		],
		[
			"After setup, start a new chat. The model rule applies to new sessions.",
			"The updated model rule applies before your next prompt.",
		],
		[
			/^Watch the todo list[\s\S]*?(?=^Next:)/m,
			"Look for the Feature playbook's steps in the reply or in a todo tool if one is available. Send follow-ups in the same session. Invoke `/poteto-mode` again to reload the skill or route a new task.\n\n",
		],
	],
	[`${guide}02-poteto-mode.md`]: [
		["copies that playbook's steps into the todo list", "lists that playbook's steps"],
		[
			"Watch the todo list fill with the Bug fix steps.",
			"Look for the Bug fix steps in the reply or in a todo tool.",
		],
		[
			/^Short works because.*$/m,
			"Short follow-ups work because the playbook gives the task structure. Invoke `/poteto-mode` again when you want to reload the skill or route a new task.",
		],
		[
			/^## Give parallel work its own machine\n\n[^\n]+/m,
			"## Give parallel work its own worktree\n\nGive independent changes separate worktrees and explicit file paths. Pi delegates share the parent session's workspace and do not provision cloud machines. Use different ports or build directories when the tasks would otherwise collide.",
		],
	],
	[`${guide}07-overnight.md`]: [
		["an isolated worktree or cloud agent", "an isolated worktree"],
		["/loop until done.", "continue until done."],
		[
			/^- `\/loop` is Cursor's.*$/m,
			"- Pi has no built-in `/loop` wake mechanism. Keep the Pi session running during the active task. If the turn ends before the finish condition passes, send another prompt to resume.",
		],
		["restart Cursor", "restart Pi"],
		[
			/^A \[Cursor Project\][\s\S]*?(?=^One prompt)/m,
			`Use separate Pi sessions and Git worktrees for independent projects. Give each session a finish condition and keep its decision log in that worktree. Pi delegates return their results during the parent turn. They do not carry on after the parent session closes.

`,
		],
		["One prompt can carry a whole Project", "One prompt can carry a whole project"],
		[
			/^pstack ships this as a dormant.*$/m,
			"The upstream [Benny pack](../../automations/benny/README.md) requires Cursor Automations. The Pi adaptor does not include a scheduler or an event-driven automation service.",
		],
		["Give `/loop` a predicate", "Give the agent a predicate"],
	],
	[`${guide}09-make-it-yours.md`]: [
		["through Cursor's built-in `create-skill` flow", "using Pi's `SKILL.md` format"],
		["`.cursor/rules/**`, `.cursor/skills/**`", "`.pi/skills/**`"],
		["routes through Cursor's built-in `create-skill`", "uses the Pi skill format"],
		[
			/^One situational skill is for Grok Bot users\..*$/m,
			"The upstream [`/make-bot-ui`](../../skills/make-bot-ui/SKILL.md) workflow depends on a webhook routine that this Pi adaptor does not supply.",
		],
	],
	[`${guide}10-recipes-and-pitfalls.md`]: [
		["gives `/loop` nothing to check", "gives the agent nothing to check"],
		['Run them as cloud agents, or say "own worktree per attempt".', 'Say "own worktree per attempt".'],
	],
};

export function adaptPiDocs(path, body, skills) {
	for (const [source, replacement] of edits[path] ?? []) {
		const next = body.replace(source, replacement);
		if (next === body) throw new Error(`Upstream text for a Pi documentation edit changed: ${path}: ${source}`);
		body = next;
	}
	return body.replaceAll(".cursor/skills/", ".pi/skills/").replace(/^.*$/gm, (line) => {
		if (line.startsWith("![")) return line;
		return line.replace(/(?<![\w:/])\/([a-z][a-z0-9-]*)(?![\w/-])/g, (command, name) => {
			if (!skills.has(name)) return command;
			return line.startsWith("#") ? name : `/skill:${name}`;
		});
	});
}
