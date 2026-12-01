# viaSimp

Audit findings: 1 unproven path.

File: `Unsound.lean` · Module: `Unsound` · Lean: `v4.34.1`
Lemmas: 2 drawn of 2 · Proof blocks: 1 drawn of 1.

## Doubt paths
1. unproven gap (sorry) in simpSorry (22:63): viaSimp -> simpSorry

## Axioms
- `propext` (standard)
- `sorryAx` (unproven gap (sorry))

## Goals
- **root** (restsOn, assigned, proof)
  `⊢ 3 = 3 + 1`
  Tactics: `simp`

## Lemmas
- `viaSimp` (theorem, Unsound:23)
  `3 = 3 + 1`
  Library: of_eq_true
- `simpSorry` (theorem, Unsound:22)
  `∀ (n : Nat), n = n + 1 ↔ True`
