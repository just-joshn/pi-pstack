# useB

Audit findings: 2 unproven paths.

File: `MutualEdges.lean` · Module: `MutualEdges` · Lean: `v4.34.1`
Lemmas: 2 drawn of 2 · Proof blocks: 1 drawn of 1.

## Doubt paths
1. unproven gap (sorry) in b1 (36:12): useB -> b3
2. unproven gap (sorry) in b2 (39:12): useB -> b3

## Axioms
- `sorryAx` (unproven gap (sorry))

## Goals
- **root** (restsOn, assigned, proof)
  `n : Nat`
  `⊢ n = n`
  Tactics: `exact (b3 n).1`

## Lemmas
- `useB` (theorem, MutualEdges:45)
  `∀ (n : Nat), n = n`
  Library: And.left
- `b3` (theorem, MutualEdges:41)
  `∀ (n : Nat), n = n ∧ True`
  Library: And.right, trivial
