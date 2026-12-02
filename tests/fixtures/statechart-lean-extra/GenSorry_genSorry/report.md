# genSorry

Audit findings: unproven proof steps.

File: `GenSorry.lean` · Module: `GenSorry` · Lean: `v4.34.1`
Lemmas: 1 drawn of 1 · Proof blocks: 3 drawn of 3.

## Axioms
None.

## Goals
- **root** (clean, assigned, sorry)
  `⊢ True`
  Tactics: `generalize (by sorry : Nat) = n`
- **root.0** (clean, assigned, proof)
  `n : Nat`
  `⊢ True`
  Tactics: `trivial`
- **root.1** (sorry, assigned, sorry)
  `⊢ Nat`
  Tactics: `sorry`

## Lemmas
- `genSorry` (theorem, GenSorry:1)
  `True`
