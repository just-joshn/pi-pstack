# p0

Audit findings: 1 unproven path.

File: `MutualEdges.lean` · Module: `MutualEdges` · Lean: `v4.34.1`
Lemmas: 2 drawn of 2 · Proof blocks: 1 drawn of 1.

## Doubt paths
1. unproven gap (sorry) in p0.go (52:14): p0 -> p0.go

## Axioms
- `propext` (standard)
- `sorryAx` (unproven gap (sorry))

## Goals
- **root** (restsOn, assigned, proof)
  `n : Nat`
  `m : Nat`
  `⊢ True`
  Tactics: `exact go n m`

## Lemmas
- `p0` (theorem, MutualEdges:47)
  `∀ (n m : Nat), True`
- `p0.go` (theorem, MutualEdges:50)
  `∀ (a b : Nat), True`
  Library: Nat.lt_add_one._simp_1, of_eq_true

## Messages
- warning at 50:2: declaration uses `sorry`
