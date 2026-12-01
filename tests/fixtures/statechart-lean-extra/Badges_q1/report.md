# q1

Audit findings: 1 unproven path, failing steps.

File: `Badges.lean` · Module: `Badges` · Lean: `v4.34.1`
Lemmas: 1 drawn of 1 · Proof blocks: 3 drawn of 3.

## Doubt paths
1. failing step in q1: q1

## Axioms
- `sorryAx` (unproven gap (sorry))

## Goals
- **root** (clean, assigned, proof)
  `n : Nat`
  `⊢ False ∧ True`
  Tactics: `constructor`
- **root.0 (left)** (restsOn, assigned, proof)
  `n : Nat`
  `⊢ False`
  Tactics: `exact (q2 (n + 1)).1`
- **root.1 (right)** (sorry, assigned, sorry)
  `n : Nat`
  `⊢ True`
  Tactics: `sorry`

## Lemmas
- `q1` (theorem, Badges:2)
  `∀ (n : Nat), False ∧ True`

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
