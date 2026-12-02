# n4Clean

Clean. Closed proof resting on no axioms.

File: `Coverage.lean` · Module: `Coverage` · Lean: `v4.34.1`
Lemmas: 1 drawn of 1 · Proof blocks: 3 drawn of 3.

## Axioms
None.

## Goals
- **root** (clean, assigned, proof)
  `⊢ 1 = 1 ∧ 2 = 2`
  Tactics: `have midFact : 3 = 3 := rfl`; `constructor`
- **root.0 (left)** (clean, assigned, proof)
  `midFact : 3 = 3`
  `⊢ 1 = 1`
  Tactics: `exact rfl`
- **root.1 (right)** (clean, assigned, proof)
  `midFact : 3 = 3`
  `⊢ 2 = 2`
  Tactics: `exact rfl`

## Lemmas
- `n4Clean` (theorem, Coverage:34)
  `1 = 1 ∧ 2 = 2`
