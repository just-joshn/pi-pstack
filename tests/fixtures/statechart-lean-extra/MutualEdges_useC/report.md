# useC

Audit findings: 2 unproven paths.

File: `MutualEdges.lean` · Module: `MutualEdges` · Lean: `v4.34.1`
Lemmas: 2 drawn of 2 · Proof blocks: 1 drawn of 1.

## Doubt paths
1. unproven gap (sorry) in c1 (4:9): useC -> c1
2. unproven gap (sorry) in c2 (9:9): useC -> c1

## Axioms
- `propext` (standard)
- `sorryAx` (unproven gap (sorry))

## Goals
- **root** (restsOn, assigned, proof)
  `n : Nat`
  `⊢ n = n`
  Tactics: `exact (c1 n).1`

## Lemmas
- `useC` (theorem, MutualEdges:13)
  `∀ (n : Nat), n = n`
  Library: And.left
- `c1` (theorem, MutualEdges:2)
  `∀ (n : Nat), n = n ∧ True`
  Library: And.right, Nat.lt_add_one._simp_1, of_eq_true
