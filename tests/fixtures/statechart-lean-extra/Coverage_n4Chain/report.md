# n4Chain

Audit findings: 1 unproven path.

File: `Coverage.lean` · Module: `Coverage` · Lean: `v4.34.1`
Lemmas: 2 drawn of 2 · Proof blocks: 3 drawn of 3.

## Doubt paths
1. unproven gap (sorry) in gapU (27:27): n4Chain -> gapU

## Axioms
- `sorryAx` (unproven gap (sorry))

## Goals
- **root** (restsOn, assigned, proof)
  `⊢ 1 = 2 ∧ 1 = 2`
  Tactics: `have h : 1 = 2 := gapU`; `constructor`
- **root.0 (left)** (clean, assigned, proof)
  `h : 1 = 2`
  `⊢ 1 = 2`
  Tactics: `exact h`
- **root.1 (right)** (restsOn, assigned, proof)
  `h : 1 = 2`
  `⊢ 1 = 2`
  Tactics: `exact gapU`

## Lemmas
- `n4Chain` (theorem, Coverage:28)
  `1 = 2 ∧ 1 = 2`
- `gapU` (theorem, Coverage:27)
  `1 = 2`
