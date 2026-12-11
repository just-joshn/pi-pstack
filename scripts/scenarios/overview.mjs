// The overview diagram's branches are routes that other rows replay, plus two Pi entry points that differ from the
// reference and wait for the operator's decision.
export default []

const replay = (branch, evidence) => ({ branch, status: 'replay', evidence })

export const accounted = [
  {
    branch: 'a>b',
    status: 'difference',
    approved: 'D2',
    evidence:
      'Pi runs /setup-pstack as a native command with dialogs that write role-settings.json (`test/integration/session.test.ts`, `test/integration/setup.test.ts`). The Claude Code reference has the model follow setup-pstack/SKILL.md and write ~/.claude/rules/pstack-models.md (claude-code.md setup-pstack section).'
  },
  {
    branch: 'a>c',
    status: 'test',
    evidence: 'With no settings file, each role takes its default (`test/unit/models.test.ts`), as the reference uses the skill default slug when the rule or line is missing (claude-code.md Models).'
  },
  replay('c>d', 'routing/named-route'),
  {
    branch: 'c>e',
    status: 'difference',
    approved: 'D3',
    evidence:
      'Pi offers /pstack-mode on|off, which attaches Poteto mode to every later task on the session branch (`test/integration/session.test.ts`). The Claude Code guide has no Custom Mode row, so the reference user invokes /pstack:poteto-mode for each task.'
  },
  replay('c>f', 'swarm/coverage'),
  replay('h>i', 'routing/named-route'),
  replay('h>j', 'routing/no-fit'),
  replay('m>n', 'principles/delegation'),
  replay('m>o', 'bug-fix/fixed'),
  replay('p>q', 'bug-fix/inconclusive'),
  replay('p>r', 'bug-fix/fixed'),
  replay('q>o', 'tdd/failed-green-revises-fix'),
  replay('q>u', 'bug-fix/inconclusive'),
  replay('r>s', 'opening-a-pr/ready-pr-off-trunk'),
  replay('r>t', 'routing/named-route'),
  replay('v>u', 'babysit/drive-waits-for-owner'),
  replay('v>w', 'shipping/contiguous-run-stops-at-first-gap'),
  replay('y', 'swarm/coverage')
]
