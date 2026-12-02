# useAx

Audit findings: 1 unproven path.

File: `Badges.lean` · Module: `Badges` · Lean: `v4.34.1`
Lemmas: 3 drawn of 3 · Proof blocks: 1 drawn of 1.

## Doubt paths
1. custom axiom myAx: useAx -> midAx -> myAx

## Axioms
- `myAx` (custom axiom)

## Goals
- **root** (restsOn, assigned, proof)
  `⊢ True`
  Tactics: `exact midAx`

## Lemmas
- `useAx` (theorem, Badges:55)
  `True`
- `midAx` (theorem, Badges:54)
  `True`
- `myAx` (axiom, Badges:53)
  `True`
