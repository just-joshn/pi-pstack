# tmSorry

Audit findings: 2 unproven paths.

File: `Coverage.lean` · Module: `Coverage` · Lean: `v4.34.1`
Lemmas: 2 drawn of 2 · Proof blocks: 2 drawn of 2.
Note: proof.mmd covers only the tactic sub-proofs; term-mode parts of the theorem are omitted from the proof tree.

## Doubt paths
1. unproven gap (sorry) in tmSorry (22:20): tmSorry
2. unproven gap (sorry) in gap23 (16:28): tmSorry -> gap23

## Axioms
- `sorryAx` (unproven gap (sorry))

## Goals
- **root0** (clean, assigned, proof)
  `h : 1 = 2`
  `⊢ 1 = 2`
  Tactics: `exact h`
- **root1** (restsOn, assigned, proof)
  `h : 1 = 2`
  `⊢ 2 = 3`
  Tactics: `exact gap23`

## Lemmas
- `tmSorry` (theorem, Coverage:21)
  `1 = 2 ∧ 2 = 3`
- `gap23` (theorem, Coverage:16)
  `2 = 3`

## Messages
- warning at 21:8: declaration uses `sorry`
