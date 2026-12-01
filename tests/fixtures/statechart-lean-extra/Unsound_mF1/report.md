# mF1

Audit findings: 1 unproven path, failing steps.

File: `Unsound.lean` · Module: `Unsound` · Lean: `v4.34.1`
Lemmas: 1 drawn of 1 · Proof blocks: 1 drawn of 1.

## Doubt paths
1. failing step in mF1: mF1

## Axioms
- `sorryAx` (unproven gap (sorry))

## Goals
- **root** (restsOn, assigned, proof)
  `n : Nat`
  `⊢ False`
  Tactics: `exact mF2 (n + 1)`

## Lemmas
- `mF1` (theorem, Unsound:2)
  `∀ (n : Nat), False`

## Messages
- error at 2:10: fail to show termination for
  mF1
  mF2
with errors
failed to infer structural recursion:
Cannot use parameters n of mF1 and n of mF2:
  failed to eliminate recursive application
    mF2 (n + 1)


Could not find a decreasing measure.
The basic measures relate at each recursive call as follows:
(<, ≤, =: relation proved, ? all proofs failed, _: no proof attempted)
Call from mF1 to mF2 at 2:44-55:
  n
n ?
Call from mF2 to mF1 at 3:44-55:
  n
n _

Please use `termination_by` to specify a decreasing measure.
