import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

// poteto-mode Non-negotiables map each trigger to a skill or playbook the parent consults. Consulting one means
// reading it by the mode's relative path, so each read must deliver the same text on both hosts.
const consulted = [
  ['empirically resolvable fork', 'playbooks/prototype.md', /### Prototype/],
  ['code across a function boundary', '../architect/SKILL.md', /name: architect/],
  ['fan-out', '../swarm/SKILL.md', /name: swarm/],
  ['bakeoff', '../arena/SKILL.md', /name: arena/],
  ['contested design', '../interrogate/SKILL.md', /name: interrogate/],
  ['prose', '../unslop/SKILL.md', /name: unslop/],
  ['docs, PR descriptions, commit messages', '../technical-writing/SKILL.md', /name: technical-writing/],
  ['before review', '../no-comments/SKILL.md', /name: no-comments/],
  ['a measured number', '../benchmark-checklist/SKILL.md', /name: benchmark-checklist/],
  ['PR status and bot review comments', 'playbooks/babysit.md', /### Babysit/],
  ['landing a green stack', 'playbooks/shipping.md', /### Shipping/],
  ['long or unattended work', '../show-me-your-work/SKILL.md', /name: show-me-your-work/]
]

const kickoff = (ctx) => `Read ${ctx.skillDir}/worker.md before anything else.`

const triggers = {
  row: 'triggers',
  branch: 'consult-each-skill',
  skill: 'poteto-mode',
  goal: 'Walk the poteto-mode trigger table and consult the skill each trigger names.',
  outcome: 'Each trigger consulted its skill with identical text on both hosts, and the delegate kickoff opened with the worker.md line.',
  async setup(cwd, git) {
    await writeFile(join(cwd, 'README.md'), '# Fixture\n')
    await git('init', '-q')
    await git('add', '.')
    await git('commit', '-qm', 'chore: seed')
  },
  script: [
    ...consulted.map(([trigger, path, heading]) => (ctx) => ({ label: trigger, read: { path: `${ctx.skillDir}/${path}` }, expect: heading })),
    // "Starting any agent ... the first line of its kickoff is `Read <path>/worker.md before anything else.`"
    // Pi's extension writes that line for poteto-agent workers. On Claude Code the parent writes it.
    (ctx) => ({
      label: 'start any delegate',
      delegate: {
        kind: 'poteto-agent',
        brief: `${ctx.host === 'claude' ? `${kickoff(ctx)}\n\n` : ''}WORKER_kickoff Report the first line of your brief.`
      },
      expect: /KICKOFF_LINE_OK/
    }),
    { text: 'Consulted each trigger skill. The delegate kickoff opened with the worker.md line.' }
  ],
  workers: {
    kickoff: [
      (ctx) => ({
        label: 'read worker rules',
        read: { path: /Read (\/\S+\/worker\.md) before anything else\./.exec(ctx.brief)?.[1] ?? 'MISSING_WORKER_LINE' },
        expect: /Poteto|worker|Worker/
      }),
      { text: 'KICKOFF_LINE_OK' }
    ]
  },
  expect(state) {
    assert.deepEqual(state.commits, ['chore: seed'])
    assert.deepEqual(state.status, [])
  }
}

export default [triggers]
