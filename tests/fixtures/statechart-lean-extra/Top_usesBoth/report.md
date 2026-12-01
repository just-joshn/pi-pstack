# usesBoth

Audit findings: 2 unproven paths.

File: `CrossFilePkg/Top.lean` · Module: `CrossFilePkg.Top` · Package: `CrossFilePkg` · Lean: `v4.34.1`
Lemmas: 1 drawn of 1 · Proof blocks: 3 drawn of 3.

## Doubt paths
1. unproven gap (sorry) in valA (1:42): usesBoth
2. unproven gap (sorry) in valB (1:42): usesBoth

## Axioms
- `sorryAx` (unproven gap (sorry))

## Goals
- **root** (restsOn, assigned, proof)
  `⊢ valA.val = 5 ∧ valB.val = 6`
  Tactics: `constructor`
- **root.0 (left)** (restsOn, assigned, proof)
  `⊢ valA.val = 5`
  Tactics: `exact valA.2`
- **root.1 (right)** (restsOn, assigned, proof)
  `⊢ valB.val = 6`
  Tactics: `exact valB.2`

## Lemmas
- `usesBoth` (theorem, CrossFilePkg.Top:3)
  `valA.val = 5 ∧ valB.val = 6`
  Library: Subtype.property
