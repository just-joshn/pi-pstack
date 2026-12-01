# useA

Audit findings: 2 unproven paths.

File: `MutualEdges.lean` · Module: `MutualEdges` · Lean: `v4.34.1`
Lemmas: 2 drawn of 2 · Proof blocks: 1 drawn of 1.

## Doubt paths
1. unproven gap (sorry) in a1 (18:9): useA -> a3
2. unproven gap (sorry) in a2 (23:9): useA -> a3

## Axioms
- `propext` (standard)
- `sorryAx` (unproven gap (sorry))

## Goals
- **root** (restsOn, assigned, proof)
  `n : Nat`
  `⊢ n = n`
  Tactics: `exact (a3 n).1`

## Lemmas
- `useA` (theorem, MutualEdges:32)
  `∀ (n : Nat), n = n`
  Library: And.left
- `a3` (theorem, MutualEdges:26)
  `∀ (n : Nat), n = n ∧ True`
  Library: And.right, Nat.lt_add_one._simp_1, of_eq_true, trivial
