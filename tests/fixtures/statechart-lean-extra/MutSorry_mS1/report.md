# mS1

Audit findings: 1 unproven path.

File: `MutSorry.lean` · Module: `MutSorry` · Lean: `v4.34.1`
Lemmas: 1 drawn of 1 · Proof blocks: 1 drawn of 1.
Note: proof.mmd covers only the tactic sub-proofs; term-mode parts of the theorem are omitted from the proof tree.

## Doubt paths
1. unproven gap (sorry) in mS2 (6:14): mS1

## Axioms
- `sorryAx` (unproven gap (sorry))

## Goals
- **root** (restsOn, assigned, proof)
  `k : Nat`
  `⊢ k + 1 = k + 1`
  Tactics: `have _ := mS2 k`; `rfl`

## Lemmas
- `mS1` (theorem, MutSorry:2)
  `∀ (n : Nat), n = n`

## Messages
- warning at 2:10: declaration uses `sorry`
