# a1

Audit findings: 2 unproven paths.

File: `MutualEdges.lean` · Module: `MutualEdges` · Lean: `v4.34.1`
Lemmas: 1 drawn of 1 · Proof blocks: 3 drawn of 3.

## Doubt paths
1. unproven gap (sorry) in a1 (18:9): a1
2. unproven gap (sorry) in a2 (23:9): a1

## Axioms
- `propext` (standard)
- `sorryAx` (unproven gap (sorry))

## Goals
- **root** (clean, assigned, proof)
  `n : Nat`
  `⊢ n = n ∧ True`
  Tactics: `match n with`
- **root.0** (sorry, assigned, sorry)
  `n : Nat`
  `⊢ 0 = 0 ∧ True`
  Tactics: `sorry`
- **root.1** (restsOn, assigned, proof)
  `n : Nat`
  `k : Nat`
  `⊢ k + 1 = k + 1 ∧ True`
  Tactics: `exact ⟨rfl, (a2 k).2⟩`

## Lemmas
- `a1` (theorem, MutualEdges:16)
  `∀ (n : Nat), n = n ∧ True`
  Library: And.right, Nat.lt_add_one._simp_1, of_eq_true, trivial

## Messages
- warning at 16:8: declaration uses `sorry`
