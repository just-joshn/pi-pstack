# CrossPkg.top

Audit findings: 1 unproven path.

File: `CrossPkg/Top.lean` · Module: `CrossPkg.Top` · Package: `CrossPkg` · Lean: `v4.34.1`
Lemmas: 3 drawn of 3 · Proof blocks: 1 drawn of 1.

## Doubt paths
1. unproven gap (sorry) in CrossPkg.imp (9:22): CrossPkg.top -> CrossPkg.imp

## Axioms
- `propext` (standard)
- `sorryAx` (unproven gap (sorry))

## Goals
- **root** (restsOn, assigned, proof)
  `⊢ True ∧ True`
  Tactics: `exact ⟨imp 0, innocent⟩`

## Lemmas
- `CrossPkg.top` (theorem, CrossPkg.Top:10)
  `True ∧ True`
- `CrossPkg.imp` (theorem, CrossPkg.Base:8)
  `∀ (n : Nat), True`
  Library: Nat.lt_add_one._simp_1, of_eq_true
- `CrossPkg.innocent` (theorem, CrossPkg.Top:9)
  `True`
