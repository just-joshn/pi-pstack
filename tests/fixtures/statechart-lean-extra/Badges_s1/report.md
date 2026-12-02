# s1

Audit findings: 1 unproven path, failing steps.

File: `Badges.lean` · Module: `Badges` · Lean: `v4.34.1`
Lemmas: 1 drawn of 1 · Proof blocks: 3 drawn of 3.

## Doubt paths
1. failing step in s1: s1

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
  Tactics: `exact (s2 (n + 1)).1`
- **root.1 (right)** (error, assigned, error)
  `n : Nat`
  `⊢ True`
  Tactics: `exact 1`
  Failing step: `exact 1`

## Lemmas
- `s1` (theorem, Badges:13)
  `∀ (n : Nat), False ∧ True`

## Messages
- error at 16:10: numerals are data in Lean, but the expected type is a proposition
  True : Prop
- error at 13:8: fail to show termination for
  s1
  s2
with errors
failed to infer structural recursion:
Cannot use parameters n of s1 and n of s2:
  failed to eliminate recursive application
    s2 (n + 1)


Could not find a decreasing measure.
The basic measures relate at each recursive call as follows:
(<, ≤, =: relation proved, ? all proofs failed, _: no proof attempted)
Call from s1 to s2 at 15:11-21:
  n
n ?
Call from s2 to s1 at 19:11-21:
  n
n _

Please use `termination_by` to specify a decreasing measure.
