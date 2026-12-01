# b1

Audit findings: 2 unproven paths.

File: `MutualEdges.lean` · Module: `MutualEdges` · Lean: `v4.34.1`
Lemmas: 1 drawn of 1 · Proof blocks: 2 drawn of 2.

## Doubt paths
1. unproven gap (sorry) in b1 (36:12): b1
2. unproven gap (sorry) in b2 (39:12): b1

## Axioms
- `sorryAx` (unproven gap (sorry))

## Goals
- **root0** (sorry, assigned, sorry)
  `⊢ 0 = 0 ∧ True`
  Tactics: `sorry`
- **root1** (restsOn, assigned, proof)
  `k : Nat`
  `⊢ k + 1 = k + 1 ∧ True`
  Tactics: `exact ⟨rfl, (b2 k).2⟩`

## Lemmas
- `b1` (theorem, MutualEdges:35)
  `∀ (n : Nat), n = n ∧ True`
  Library: And.right, trivial

## Messages
- warning at 35:8: declaration uses `sorry`
- warning at 35:8: declaration uses `sorry`
