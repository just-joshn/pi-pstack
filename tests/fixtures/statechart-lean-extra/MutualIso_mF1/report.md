# mF1

Audit findings: 1 unproven path, failing steps.

File: `MutualIso.lean` · Module: `MutualIso` · Lean: `v4.34.1`
Lemmas: 1 drawn of 1 · Proof blocks: 1 drawn of 1.

## Doubt paths
1. failing step in mF1: mF1

## Axioms
- `sorryAx` (unproven gap (sorry))

## Goals
- **root** (restsOn, assigned, proof)
  `n : Nat`
  `⊢ True`
  Tactics: `exact mF2 n`

## Lemmas
- `mF1` (theorem, MutualIso:17)
  `∀ (n : Nat), True`

## Messages
- error at 17:8: fail to show termination for
  mF1
  mF2
with errors
failed to infer structural recursion:
Not considering parameter n of mF1:
  it is unchanged in the recursive calls
Not considering parameter n of mF2:
  it is unchanged in the recursive calls
no parameters suitable for structural recursion

well-founded recursion cannot be used, `mF1` does not take any (non-fixed) arguments
