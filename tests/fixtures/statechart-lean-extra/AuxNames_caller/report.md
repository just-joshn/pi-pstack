# caller

Audit findings: 4 unproven paths.

File: `AuxNames.lean` · Module: `AuxNames` · Lean: `v4.34.1`
Lemmas: 5 drawn of 5 · Proof blocks: 1 drawn of 1.

## Doubt paths
1. unproven gap (sorry) in S.foo.eq_1 (1:32): caller -> S.foo.eq_1
2. unproven gap (sorry) in _under (4:28): caller -> _under
3. unproven gap (sorry) in match_1 (2:29): caller -> match_1
4. unproven gap (sorry) in proof_1 (3:29): caller -> proof_1

## Axioms
- `sorryAx` (unproven gap (sorry))

## Goals
- **root** (restsOn, assigned, proof)
  `⊢ True ∧ True ∧ True ∧ True`
  Tactics: `exact ⟨S.foo.eq_1, match_1, proof_1, _under⟩`

## Lemmas
- `caller` (theorem, AuxNames:5)
  `True ∧ True ∧ True ∧ True`
- `S.foo.eq_1` (theorem, AuxNames:1)
  `True`
- `_under` (theorem, AuxNames:4)
  `True`
- `match_1` (theorem, AuxNames:2)
  `True`
- `proof_1` (theorem, AuxNames:3)
  `True`
