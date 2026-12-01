# armSorry

Audit findings: 1 unproven path.

File: `Unsound.lean` · Module: `Unsound` · Lean: `v4.34.1`
Lemmas: 1 drawn of 1 · Proof blocks: 1 drawn of 1.
Note: proof.mmd covers only the tactic sub-proofs; term-mode parts of the theorem are omitted from the proof tree.

## Doubt paths
1. unproven gap (sorry) in armSorry (14:13): armSorry

## Axioms
- `sorryAx` (unproven gap (sorry))

## Goals
- **root** (sorry, assigned, proof)
  `⊢ 0 = 0 ∨ 0 = 0`
  Tactics: `left`; `rfl`

## Lemmas
- `armSorry` (theorem, Unsound:12)
  `∀ (n : Nat), n = 0 ∨ n = 0`

## Messages
- warning at 12:8: declaration uses `sorry`
