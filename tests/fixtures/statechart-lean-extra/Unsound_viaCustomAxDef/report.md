# viaCustomAxDef

Audit findings: 1 unproven path.

File: `Unsound.lean` · Module: `Unsound` · Lean: `v4.34.1`
Lemmas: 2 drawn of 2 · Proof blocks: 1 drawn of 1.

## Doubt paths
1. custom axiom myAx: viaCustomAxDef -> myAx

## Axioms
- `myAx` (custom axiom)

## Goals
- **root** (restsOn, assigned, proof)
  `⊢ 1 = 2`
  Tactics: `exact viaAxDef`

## Lemmas
- `viaCustomAxDef` (theorem, Unsound:30)
  `1 = 2`
- `myAx` (axiom, Unsound:28)
  `1 = 2`
