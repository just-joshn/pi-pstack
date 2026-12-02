# p5Mix

Audit findings: 2 unproven paths.

File: `Coverage.lean` · Module: `Coverage` · Lean: `v4.34.1`
Lemmas: 6 drawn of 6 · Proof blocks: 1 drawn of 1.

## Doubt paths
1. custom axiom p5Ax: p5Mix -> p5MidAx -> p5Ax
2. unchecked native code (p5NatLeaf._native.native_decide.ax_1): p5Mix -> p5MidNat -> p5NatLeaf -> p5NatLeaf._native.native_decide.ax_1

## Axioms
- `p5Ax` (custom axiom)
- `p5NatLeaf._native.native_decide.ax_1` (unchecked native code)

## Goals
- **root** (restsOn, assigned, proof)
  `⊢ True ∧ 1 + 1 = 2`
  Tactics: `exact ⟨p5MidAx, p5MidNat⟩`

## Lemmas
- `p5Mix` (theorem, Coverage:73)
  `True ∧ 1 + 1 = 2`
- `p5Ax` (axiom, Coverage:69)
  `True`
- `p5MidAx` (theorem, Coverage:70)
  `True`
- `p5MidNat` (theorem, Coverage:72)
  `1 + 1 = 2`
- `p5NatLeaf` (theorem, Coverage:71)
  `1 + 1 = 2`
  Library: of_decide_eq_true
- `p5NatLeaf._native.native_decide.ax_1` (axiom, Coverage:71)
  `decide (1 + 1 = 2) = true`
