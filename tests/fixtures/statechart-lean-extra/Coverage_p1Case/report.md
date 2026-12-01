# p1Case

Audit findings: 2 unproven paths, failing steps.

File: `Coverage.lean` · Module: `Coverage` · Lean: `v4.34.1`
Lemmas: 1 drawn of 1 · Proof blocks: 2 drawn of 2.
Note: proof.mmd covers only the tactic sub-proofs; term-mode parts of the theorem are omitted from the proof tree.

## Doubt paths
1. failing step in p1Case (41:13): p1Case
2. unproven gap (sorry) in p1Case (41:6): p1Case

## Axioms
- `sorryAx` (unproven gap (sorry))

## Goals
- **root0** (sorry, assigned, sorry)
  `⊢ 1 = 2`
  Tactics: `sorry`
- **root1** (clean, assigned, proof)
  `⊢ 4 = 4`
  Tactics: `rfl`

## Lemmas
- `p1Case` (theorem, Coverage:40)
  `1 = 2 ∧ True ∧ 4 = 4`

## Messages
- error at 41:13: Unknown identifier `nopeTerm`
