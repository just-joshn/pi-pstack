# t1term

Clean. Closed proof resting on no axioms.

File: `Badges.lean` · Module: `Badges` · Lean: `v4.34.1`
Lemmas: 1 drawn of 1 · Proof blocks: 4 drawn of 4.

## Axioms
None.

## Goals
- **root0** (clean, assigned, proof)
  `n : Nat`
  `⊢ n = n`
  Tactics: `match n with`
- **root0.0** (clean, assigned, proof)
  `n : Nat`
  `⊢ 0 = 0`
  Tactics: `rfl`
- **root0.1** (clean, assigned, proof)
  `n : Nat`
  `k : Nat`
  `⊢ k + 1 = k + 1`
  Tactics: `have _ := t1term k`; `rfl`
- **root1** (clean, assigned, proof)
  `k : Nat`
  `x✝ : ∀ (y : Nat), InvImage (fun x1 x2 => x1 < x2) (fun x => x) y k.succ → y = y`
  `⊢ k < k.succ`
  Tactics: `exact Nat.lt_succ_self k`

## Lemmas
- `t1term` (theorem, Badges:26)
  `∀ (n : Nat), n = n`
  Library: Nat.lt_succ_self
