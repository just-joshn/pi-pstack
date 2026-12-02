# mcA

Audit findings: 1 unproven path.

File: `Coverage.lean` · Module: `Coverage` · Lean: `v4.34.1`
Lemmas: 2 drawn of 2 · Proof blocks: 1 drawn of 1.

## Doubt paths
1. unproven gap (sorry) in mcA (46:2): mcA

## Axioms
- `sorryAx` (unproven gap (sorry))

## Goals
- **root** (sorry, assigned, proof)
  `⊢ True`
  Tactics: `have _ := mcB`; `sorry`

## Lemmas
- `mcA` (theorem, Coverage:44)
  `True`
- `mcB` (theorem, Coverage:47)
  `True`

## Messages
- warning at 44:8: declaration uses `sorry`
