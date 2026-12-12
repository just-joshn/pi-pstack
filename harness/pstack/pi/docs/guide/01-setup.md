# Set up pstack

Install the Pi package, pick which models pstack uses, and run your first task.

## Install the package

Use Pi 1.10.0 with Node 22.19.0 or newer. From the Pi adaptor repository root, run:

```sh
pi install "$PWD"
pi list
```

For a local tarball, follow the [tarball install instructions](../../README.md#install). If Pi is already open, run `/reload`. See the [Pi adaptor](../harness/pi.md) for tool and model mappings.

If Pi reports that no models are available, run `/login` or follow [Pi's provider setup instructions](https://docs.pi.dev/latest/providers) before choosing pstack models.

## Pick your models

Run:

```text
/skill:setup-pstack
```

[`/skill:setup-pstack`](../../skills/setup-pstack/SKILL.md) lists available Pi models, asks for a reasoning budget, and proposes models for each role. Confirm the choices to write `pstack-models.md` in your Pi agent directory. The default path is `~/.pi/agent/pstack-models.md`; the setup skill uses the path reported by `pstack_models`.

The setup skill matches its role defaults against your Pi model catalog. Choose an available model as `provider/model-id` and one of its supported thinking levels. If a default is unavailable, you can use `inherit-parent`. The `auto` alias means the same thing. Both use the parent model and its thinking level.

Rerun setup to change a budget or model. Delete a role's line to use the workflow's verified default, or inherit when there is no verified default. For a panel, each entry gets its own worker.

## Accept the verification offers, or don't

At the end of setup, `/skill:setup-pstack` looks for a way to prove app behavior in your project, either a `verify-*` skill or an existing harness. If it finds neither, it offers once to generate one with [`/skill:create-verification-skill`](../../skills/create-verification-skill/SKILL.md).

Say yes and it writes `.pi/skills/verify-<app>/`, a project-local skill that teaches agents to drive your app the way a user does. It proves the skill works once before handing it over. Say no and setup moves on. You can run `/skill:create-verification-skill` yourself any time. [Verify and ship](./06-verify-and-ship.md#create-a-project-verification-skill) covers it in depth.

If you're new to pstack, say yes. An agent that can check its own work keeps going until the check passes. An agent that can't hands every result back to you to check by hand. Of everything in this guide, the verification skill pays off the most.

Then setup offers once to generate a formal verification skill with [`/skill:create-formal-verification-skill`](../../skills/create-formal-verification-skill/SKILL.md), unless the project already has one. Tests check the cases someone thought to write. A formal verification skill checks one key property of your code, such as "a job never runs twice at once", in every case within a stated scope. Say yes when your code has concurrency, retries, a state machine, or a parser, where a bug is costly and tests rarely reach the case that breaks. Otherwise say no, and run it later if that changes. [Verify and ship](./06-verify-and-ship.md#prove-a-property-with-a-formal-verification-skill) covers it.

The updated model rule applies before your next prompt.

## Keep the cost in check

pstack spends extra tokens on subagents and review panels. That's the price of the rigor. To spend fewer:

- Rerun `/skill:setup-pstack` and pick a smaller reasoning budget or cheaper models. A strong model in the main chat with cheaper, faster models in the code roles is a good split.
- Set a role to `auto` or `inherit-parent` so it runs on the chat's own model.
- Shorten a panel list. Each entry runs one subagent.
- Save `/skill:poteto-mode` for work that needs rigor. A small, obvious edit doesn't.

## Run your first task

Pick something real but small, and describe it the way you'd describe it to a colleague:

```text
/skill:poteto-mode add a --json flag to this command. text output stays byte-identical. verify both.
```

Look for the Feature playbook's steps in the reply or in a todo tool if one is available. Send follow-ups in the same session. Invoke `/skill:poteto-mode` again to reload the skill or route a new task.

Next: [Route work through `/skill:poteto-mode`](./02-poteto-mode.md).
