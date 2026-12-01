# host.two

Audit findings: 2 unproven paths.

File: `Coverage.lean` · Module: `Coverage` · Lean: `v4.34.1`
Lemmas: 2 drawn of 2 · Proof blocks: 3 drawn of 3.
Note: proof.mmd covers only the tactic sub-proofs; term-mode parts of the theorem are omitted from the proof tree.

## Doubt paths
1. unproven gap (sorry) in host.two (11:6): host.two
2. unproven gap (sorry) in host.three (13:4): host.two -> host.three

## Axioms
- `sorryAx` (unproven gap (sorry))

## Goals
- **root** (clean, assigned, proof)
  `n : Nat`
  `a : Nat`
  `⊢ 2 = 3 ∧ 1 = 2`
  Tactics: `constructor`
- **root.0 (left)** (restsOn, assigned, proof)
  `n : Nat`
  `a : Nat`
  `⊢ 2 = 3`
  Tactics: `exact three a`
- **root.1 (right)** (sorry, assigned, sorry)
  `n : Nat`
  `a : Nat`
  `⊢ 1 = 2`
  Tactics: `sorry`

## Lemmas
- `host.two` (theorem, Coverage:8)
  `∀ (a : Nat), 2 = 3 ∧ 1 = 2`
- `host.three` (theorem, Coverage:12)
  `∀ (a : Nat), 2 = 3`

## Messages
- warning at 8:2: declaration uses `sorry`
