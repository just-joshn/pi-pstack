# b3

Audit findings: 2 unproven paths.

File: `MutualEdges.lean` · Module: `MutualEdges` · Lean: `v4.34.1`
Lemmas: 1 drawn of 1 · Proof blocks: 2 drawn of 2.

## Doubt paths
1. unproven gap (sorry) in b1 (36:12): b3
2. unproven gap (sorry) in b2 (39:12): b3

## Axioms
- `sorryAx` (unproven gap (sorry))

## Goals
- **root0** (clean, assigned, proof)
  `⊢ 0 = 0 ∧ True`
  Tactics: `exact ⟨rfl, trivial⟩`
- **root1** (restsOn, assigned, proof)
  `k : Nat`
  `⊢ k + 1 = k + 1 ∧ True`
  Tactics: `exact ⟨rfl, (b1 k).2⟩`

## Lemmas
- `b3` (theorem, MutualEdges:41)
  `∀ (n : Nat), n = n ∧ True`
  Library: And.right, trivial
