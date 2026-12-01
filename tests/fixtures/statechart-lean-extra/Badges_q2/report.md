# q2

Audit findings: 1 unproven path, failing steps.

File: `Badges.lean` · Module: `Badges` · Lean: `v4.34.1`
Lemmas: 1 drawn of 1 · Proof blocks: 3 drawn of 3.

## Doubt paths
1. failing step in q2: q2

## Axioms
- `sorryAx` (unproven gap (sorry))

## Goals
- **root** (clean, assigned, proof)
  `n : Nat`
  `⊢ False ∧ 1 = 2`
  Tactics: `constructor`
- **root.0 (left)** (restsOn, assigned, proof)
  `n : Nat`
  `⊢ False`
  Tactics: `exact (q1 (n + 1)).1`
- **root.1 (right)** (restsOn, assigned, proof)
  `n : Nat`
  `⊢ 1 = 2`
  Tactics: `exact False.elim (q1 (n + 1)).1`

## Lemmas
- `q2` (theorem, Badges:6)
  `∀ (n : Nat), False ∧ 1 = 2`

## Messages
- error at 2:8: fail to show termination for
  q1
  q2
with errors
failed to infer structural recursion:
Cannot use parameters n of q1 and n of q2:
  failed to eliminate recursive application
    q2 (n + 1)


Could not find a decreasing measure.
The basic measures relate at each recursive call as follows:
(<, ≤, =: relation proved, ? all proofs failed, _: no proof attempted)
Call from q1 to q2 at 4:11-21:
  n
n ?
Call from q2 to q1 at 8:11-21:
  n
n _

Please use `termination_by` to specify a decreasing measure.
