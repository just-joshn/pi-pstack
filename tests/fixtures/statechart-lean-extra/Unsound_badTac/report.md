# badTac

Audit findings: 1 unproven path, failing steps.

File: `Unsound.lean` · Module: `Unsound` · Lean: `v4.34.1`
Lemmas: 1 drawn of 1 · Proof blocks: 1 drawn of 1.

## Doubt paths
1. failing step in badTac: badTac

## Axioms
- `sorryAx` (unproven gap (sorry))

## Goals
- **root** (restsOn, assigned, proof)
  `n : Nat`
  `⊢ n = 0`
  Tactics: `have := badTac (n + 1)`; `omega`

## Lemmas
- `badTac` (theorem, Unsound:6)
  `∀ (n : Nat), n = 0`

## Messages
- error at 6:8: fail to show termination for
  badTac
with errors
failed to infer structural recursion:
Cannot use parameter n:
  failed to eliminate recursive application
    badTac (n + 1)


failed to prove termination, possible solutions:
  - Use `have`-expressions to prove the remaining goals
  - Use `termination_by` to specify a different well-founded relation
  - Use `decreasing_by` to specify your own tactic for discharging this kind of goal
n : Nat
a✝ : ∀ (y : Nat), InvImage (fun x1 x2 => x1 < x2) (fun x => x) y n → y = 0
⊢ n + 1 < n
