# viaSimpAt

Audit findings: 1 unproven path.

File: `Unsound.lean` · Module: `Unsound` · Lean: `v4.34.1`
Lemmas: 2 drawn of 2 · Proof blocks: 1 drawn of 1.

## Doubt paths
1. unproven gap (sorry) in simpSorryNeg2 (25:49): viaSimpAt -> simpSorryNeg2

## Axioms
- `propext` (standard)
- `sorryAx` (unproven gap (sorry))

## Goals
- **root** (restsOn, assigned, proof)
  `h : 5 ∣ 10`
  `⊢ False`
  Tactics: `simp at h`

## Lemmas
- `viaSimpAt` (theorem, Unsound:26)
  `5 ∣ 10 → False`
  Library: eq_false
- `simpSorryNeg2` (theorem, Unsound:25)
  `¬5 ∣ 10`
