// Delegation branches that a replay drives, and the ones where Pi's code makes a choice the reference leaves to the
// model. Those wait for the operator's decision.
export default []

const replay = (branch, evidence) => ({ branch, status: 'replay', evidence })

export const accounted = [
  replay('b>c', 'triggers/consult-each-skill'),
  replay('b>d', 'swarm/coverage'),
  {
    branch: 'f>g',
    status: 'difference',
    approved: 'D4',
    evidence:
      "Pi's pstack_delegate reads the role table and runs an inherit-parent or auto seat on the parent model in code (`test/unit/models.test.ts`). The reference model reads the rule and omits `model` on the Agent call (claude-code.md Models)."
  },
  {
    branch: 'f>h',
    status: 'difference',
    approved: 'D4',
    evidence:
      "Pi's pstack_delegate resolves the role's configured model and effort in code, and the parent can override it with `model` (`test/unit/models.test.ts`, `test/integration/delegate-model.test.ts`). The reference model maps the slug to an Agent `model` and `effort`, and omits non-Claude models (claude-code.md Models)."
  },
  {
    branch: 'j>k',
    status: 'difference',
    approved: 'D5',
    evidence:
      'Pi resumes a finished read-only worker from a copy of its transcript, including after /clone and /fork (`test/integration/delegation.test.ts`, `scripts/smoke-package.mjs`). The reference spawns a new agent and pastes the earlier result into its brief (claude-code.md Subagent fields, resume).'
  },
  replay('j>l', 'swarm/respawn-then-gap'),
  {
    branch: 'n>o',
    status: 'difference',
    approved: 'D4',
    evidence:
      "After a provider rejects a model, Pi's pstack_delegate excludes it and falls back to the role default, then the parent model, with a notice (`test/integration/delegation.test.ts`). The reference Agent call fails and the model picks the fallback per poteto-mode."
  },
  replay('n>p', 'bug-fix/fixed'),
  replay('s', 'bug-fix/fixed')
]
