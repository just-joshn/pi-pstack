# termAx

Audit findings: 1 unproven path.

File: `Unsound.lean` · Module: `Unsound` · Lean: `v4.34.1`
Lemmas: 2 drawn of 2 · Proof blocks: 1 drawn of 1.
Note: proof.mmd covers only the tactic sub-proofs; term-mode parts of the theorem are omitted from the proof tree.

## Doubt paths
1. custom axiom myAx: termAx -> myAx

## Axioms
- `myAx` (custom axiom)

## Goals
- **root** (restsOn, assigned, proof)
  `⊢ 1 = 1`
  Tactics: `rfl`

## Lemmas
- `termAx` (theorem, Unsound:32)
  `1 = 1 ∧ 1 = 2`
- `myAx` (axiom, Unsound:28)
  `1 = 2`
