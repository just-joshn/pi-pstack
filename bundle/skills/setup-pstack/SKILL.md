---
name: setup-pstack
description: Configure which models pstack uses per role and at what reasoning budget. Detects your available models and writes an always-applied rule that overrides the skill defaults. Use for /setup-pstack, "configure pstack models", "pstack budget", or changing pstack's model choices.
---

# Setup pstack

In Pi, read [the Pi adapter](../../docs/harness/pi.md) once per session before you follow this skill. It overrides Cursor-specific tools, models, paths, and instructions.

Configure the model and reasoning budget for each pstack role. Pi displays `<agentDir>/pstack-models.md` to parent sessions; use the adapter to find the active agent directory and the file format.

## Steps

### 1. Detect available models

Use `pstack_models` to discover the available models. Match a default only when the catalog or trusted model information identifies it. A selector is the exact `provider/id`, with thinking supplied separately to `pstack_delegate`. Do not infer a model's vendor from its provider, or invent a selector. `inherit-parent` and `auto` are always valid aliases.

### 2. Load current state

Read `<agentDir>/pstack-models.md` if it exists. Use its budget and role values as the current choices. Otherwise start from the upstream default targets in step 5. Keep verified choices, role list order, and aliases on reruns. List retired roles you will drop. If an old rule says `unlimited`, propose `large`. A missing `# defaults: 3` marker means an older setup; surface unverified or changed entries instead of silently remapping them.

### 3. Budget, map, and confirm

**(a) Ask for a budget.** Use the interaction the Pi adapter provides. Offer these three options with these exact labels, and name the current budget when the rule records one. With no rule, say that `large` matches the skill defaults.

- `large — xhigh reasoning`
- `medium — high reasoning`
- `small — medium reasoning`

**(b) Apply it.** Keep any role whose family, model list, or alias the user chose. For each seat, `large` keeps its default thinking level, `medium` lowers it one step, and `small` lowers it two, on `xhigh` > `high` > `medium` > `low`. Floor the target at `low`. The Gemini 4 Neon panel seat starts at `xhigh`, not the other panel seats' `high`. Resolve a verified selector and supported thinking at or below the seat target. If you cannot verify the model or thinking, mark the seat as needing a choice. Never silently fall back to another model or to the parent. Leave `inherit-parent` and `auto` unchanged.

**(c) Show the roles and confirm.** Show each proposed role, including selector and thinking for each seat, and every unresolved or dropped entry. Offer verified choices and the two parent-model aliases. Ask the user to accept the table or change roles before writing it. Arena runners and interrogate reviewers use one worker per list entry, including aliases. The ordered `arena cross-judge pool` supplies at most one judge with a verified underlying vendor different from the parent. The aliases are never cross-judges. `swarm workers` is the default for each worker unless the task assigns models per arm.

### 4. Validate

Check every real selector and thinking value against verified availability. No role runs above `xhigh`. An unresolved entry needs a confirmed choice, including explicit `auto` or `inherit-parent` if the user wants to inherit. If confirmation is unavailable, do not write the file.

### 5. Write the rule

Write `<agentDir>/pstack-models.md` only after confirmation. Use plain Markdown, no frontmatter, with `# defaults: 3`, a `# budget: <label> (<reasoning>)` line, and one line per role in the Pi adapter's format. Replace only this file. The following are the upstream model targets for `large`, not Pi selectors or literal file contents. Resolve them before writing.

```text
feature, refactoring: claude-opus-5-5-xhigh-fast
bug-fix: claude-opus-5-5-xhigh-fast
perf-issue: claude-opus-5-5-xhigh-fast
hillclimb: claude-opus-5-5-xhigh-fast
judgment and prose: claude-opus-5-5-xhigh-fast
arena runners: claude-fable-5-2-high, claude-opus-5-5-high-fast, gemini-4-neon-xhigh
arena cross-judge pool: claude-opus-5-5-high-fast, gemini-4-neon-xhigh
swarm workers: claude-opus-5-5-high-fast
interrogate reviewers: claude-fable-5-2-high, claude-opus-5-5-high-fast, gemini-4-neon-xhigh
```

### 6. Confirm

Tell the user `<agentDir>/pstack-models.md` was written and Pi displays it to new parent sessions. Re-running this skill updates it.

### 7. Offer a verification skill (optional)

Check whether the project has a way to drive the real app for proof (a `verify-*` skill, or an existing harness). If not, offer once: "want a project-local verification skill, so agents can drive the app the way a user does and prove changes work? I can generate one with /skill:create-verification-skill." On yes, invoke `/skill:create-verification-skill` (resolves wherever pstack is installed: workspace, user, or plugin). On no, move on without pushing.

### 8. Offer a formal verification skill (optional)

Check whether the project already has a formal verification skill (a project skill that runs a model checker, a proof, or another verifier against the code). If not, offer once: "want a formal verification skill, so agents can prove a key property of your code holds in every case in scope, not only the cases tests reach? I can generate one with /skill:create-formal-verification-skill." On yes, invoke `/skill:create-formal-verification-skill` (resolves wherever pstack is installed: workspace, user, or plugin). On no, move on without pushing.
