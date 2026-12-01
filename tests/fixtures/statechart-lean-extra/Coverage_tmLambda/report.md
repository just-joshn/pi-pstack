# tmLambda

Audit findings: 1 unproven path.

File: `Coverage.lean` · Module: `Coverage` · Lean: `v4.34.1`
Lemmas: 2 drawn of 2 · Proof blocks: 2 drawn of 2.
Note: proof.mmd covers only the tactic sub-proofs; term-mode parts of the theorem are omitted from the proof tree.

## Doubt paths
1. unproven gap (sorry) in badD (17:27): tmLambda -> badD

## Axioms
- `sorryAx` (unproven gap (sorry))

## Goals
- **root0** (clean, assigned, proof)
  `h : 1 = 2`
  `⊢ 1 = 2`
  Tactics: `exact h`
- **root1** (restsOn, assigned, proof)
  `h : 1 = 2`
  `⊢ 1 = 2`
  Tactics: `exact badD`

## Lemmas
- `tmLambda` (theorem, Coverage:24)
  `1 = 2 ∧ 1 = 2`
- `badD` (theorem, Coverage:17)
  `1 = 2`
