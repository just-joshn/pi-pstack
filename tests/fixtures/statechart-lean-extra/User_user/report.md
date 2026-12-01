# CrossPkg.user

Audit findings: 1 unproven path.

File: `CrossPkg/User.lean` · Module: `CrossPkg.User` · Package: `CrossPkg` · Lean: `v4.34.1`
Lemmas: 2 drawn of 2 · Proof blocks: 1 drawn of 1.

## Doubt paths
1. unproven gap (sorry) in CrossPkg.imp (9:22): CrossPkg.user -> CrossPkg.imp

## Axioms
- `propext` (standard)
- `sorryAx` (unproven gap (sorry))

## Goals
- **root** (restsOn, assigned, proof)
  `⊢ True`
  Tactics: `exact imp 0`

## Lemmas
- `CrossPkg.user` (theorem, CrossPkg.User:9)
  `True`
- `CrossPkg.imp` (theorem, CrossPkg.Base:8)
  `∀ (n : Nat), True`
  Library: Nat.lt_add_one._simp_1, of_eq_true
