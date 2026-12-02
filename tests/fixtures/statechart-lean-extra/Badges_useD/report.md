# useD

Audit findings: 1 unproven path.

File: `Badges.lean` · Module: `Badges` · Lean: `v4.34.1`
Lemmas: 3 drawn of 3 · Proof blocks: 1 drawn of 1.

## Doubt paths
1. failing step in brokenLeaf (49:39): useD -> midD -> brokenLeaf

## Axioms
- `sorryAx` (unproven gap (sorry))

## Goals
- **root** (restsOn, assigned, proof)
  `⊢ False`
  Tactics: `exact midD`

## Lemmas
- `useD` (theorem, Badges:51)
  `False`
- `brokenLeaf` (theorem, Badges:49)
  `False`
- `midD` (theorem, Badges:50)
  `False`
