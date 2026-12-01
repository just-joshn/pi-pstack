# viaWhere

Audit findings: 1 unproven path.

File: `Unsound.lean` · Module: `Unsound` · Lean: `v4.34.1`
Lemmas: 2 drawn of 2 · Proof blocks: 1 drawn of 1.

## Doubt paths
1. unproven gap (sorry) in viaWhere.aux (37:20): viaWhere -> viaWhere.aux

## Axioms
- `sorryAx` (unproven gap (sorry))

## Goals
- **root** (restsOn, assigned, proof)
  `n : Nat`
  `⊢ n = n ∧ 1 = 2`
  Tactics: `exact ⟨rfl, aux⟩`

## Lemmas
- `viaWhere` (theorem, Unsound:34)
  `∀ (n : Nat), n = n ∧ 1 = 2`
- `viaWhere.aux` (theorem, Unsound:37)
  `1 = 2`

## Messages
- warning at 37:2: declaration uses `sorry`
