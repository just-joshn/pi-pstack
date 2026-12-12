---
name: arena
description: "Spawn N parallel candidates at the same task, pick a base, graft the strongest parts of the losers into it. Use for /arena, 'arena this', 'throw it in the arena', or when one attempt at a non-trivial artifact would lock in the wrong shape."
disable-model-invocation: true
---

# Arena

In Pi, read [the Pi adapter](../../docs/harness/pi.md) once per session before you follow this skill. It overrides Cursor-specific tools, models, paths, and instructions.

Open a todolist with one entry per phase (Frame, Fan out, Cross-judge, Pick, Graft, Verify) before launching anything.

## Phase A: Frame

Every candidate gets the same prompt, so the prompt is the contract.

1. State the artifact each candidate is producing.
2. Derive the rubric, 3-6 concrete gradeable criteria for what success looks like on *this* task. It is the picker's tool in Phase D. Candidates only see the task.
3. Use the `arena runners` line, or resolve the upstream Fable, Opus, and Gemini panel targets through the Pi adapter. Each `auto` or `inherit-parent` seat uses the parent model and counts as a seat. Verify selectors and thinking with `pstack_models` and follow the adapter for unverified or rejected seats. Keep at least two runners. Spawn additional candidates for distinct designs and repeat a model when judgment diversity doesn't matter.
4. Give each candidate its own output location (a git worktree where possible, otherwise `/tmp/arena-<slug>/candidate-<n>/`), per the **separate-before-serializing-shared-state** principle skill.

## Phase B: Fan out

Submit the N candidates in parallel with `pstack_delegate` as described in the Pi adapter. Give each the task, the shared grounding path, its own output path, and instructions to produce the artifact and a short rationale naming the alternatives considered and rejected.

If a candidate produces no output, proceed with N-1 and note the dropout.

## Phase C: Cross-judge

After Phase B completes, pick one read-only judge from `arena cross-judge pool` in list order, or resolve the upstream Opus and Gemini targets through the Pi adapter. Use only a verified selector whose underlying vendor differs from the parent's. A routing provider does not establish the vendor; Fable and Opus share a vendor. Aliases cannot judge. If the vendor check cannot be established or no eligible model is available, skip the judge and say why. The judge scores each candidate by path label on each rubric criterion and recommends a base.

## Phase D: Pick a base

Read every candidate end to end before picking. Score each against the rubric criterion by criterion, not on holistic feel, and compare with the cross-judge when Phase C ran one. Agreement on the base confirms the pick. Disagreement means one of you is biased or the rubric was ambiguous. Read both rationales before deciding.

Pick the base a future maintainer can extend most easily without breaking invariants. When two feel tied, prefer the cleaner boundary or smaller API, per the Laziness Protocol.

## Phase E: Graft

Walk each losing candidate once more for what is worth porting into the base, usually one or two things per candidate, not most of it. Fold each graft in by hand, per the **redesign-from-first-principles** principle skill, so the result stays coherent under one mental model. Don't paste mechanically.

If the candidates converge on one shape, that is strong agreement. Note it and ship the consensus shape. No graft is needed. If they wildly diverge, Phase A was under-specified. Reframe and re-run rather than averaging the divergence.

## Phase F: Verify

Verify the synthesized artifact like any other output, per the **prove-it-works** principle skill. If verification finds a problem the arena missed, either Phase A was wrong (re-frame and re-run) or a candidate caught it and you missed the graft (go back to Phase E). Don't paper over it.

## Outputs

One synthesized artifact, with a short synthesis note alongside naming the base and why, the cross-judge's verdict or that Phase C skipped the judge, each graft with its source candidate, what was rejected and why, any convergence or dropouts, and the verification result.
