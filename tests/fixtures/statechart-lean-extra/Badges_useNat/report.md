# useNat

Audit findings: 1 unproven path.

File: `Badges.lean` · Module: `Badges` · Lean: `v4.34.1`
Lemmas: 4 drawn of 4 · Proof blocks: 1 drawn of 1.

## Doubt paths
1. unchecked native code (natLeaf._native.native_decide.ax_1): useNat -> midNat -> natLeaf -> natLeaf._native.native_decide.ax_1

## Axioms
- `natLeaf._native.native_decide.ax_1` (unchecked native code)

## Goals
- **root** (restsOn, assigned, proof)
  `⊢ 1 + 1 = 2`
  Tactics: `exact midNat`

## Lemmas
- `useNat` (theorem, Badges:59)
  `1 + 1 = 2`
- `midNat` (theorem, Badges:58)
  `1 + 1 = 2`
- `natLeaf` (theorem, Badges:57)
  `1 + 1 = 2`
  Library: of_decide_eq_true
- `natLeaf._native.native_decide.ax_1` (axiom, Badges:57)
  `decide (1 + 1 = 2) = true`
