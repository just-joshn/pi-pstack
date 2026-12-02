# viaOpaque

Audit findings: 1 unproven path.

File: `Unsound.lean` · Module: `Unsound` · Lean: `v4.34.1`
Lemmas: 1 drawn of 1 · Proof blocks: 1 drawn of 1.

## Doubt paths
1. unproven gap (sorry) in opq (19:44): viaOpaque

## Axioms
- `sorryAx` (unproven gap (sorry))

## Goals
- **root** (restsOn, assigned, proof)
  `⊢ opq.val = 5`
  Tactics: `exact opq.2`

## Lemmas
- `viaOpaque` (theorem, Unsound:20)
  `opq.val = 5`
  Library: Subtype.property
