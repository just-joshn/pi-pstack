import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

async function setup(cwd, git) {
  await writeFile(join(cwd, 'README.md'), '# Fixture\n')
  await git('init', '-q')
  await git('add', '.')
  await git('commit', '-qm', 'chore: seed')
}
const unchanged = (state) => {
  assert.deepEqual(state.commits, ['chore: seed'])
  assert.deepEqual(state.status, [])
}

// poteto-mode Playbooks: "Match the task to a playbook and open its steps at playbooks/<title>.md".
const named = {
  row: 'routing',
  branch: 'named-route',
  skill: 'poteto-mode',
  goal: 'Explain why README.md exists, without changing anything.',
  outcome: 'The task matched the Investigation playbook, which both hosts delivered byte for byte.',
  setup,
  script: [
    (ctx) => ({ label: 'open matched playbook', read: { path: `${ctx.skillDir}/playbooks/investigation.md` }, expect: /### Investigation/ }),
    { label: 'history', bash: { command: 'git log --format=%s -- README.md' }, expect: /chore: seed/ },
    { text: 'README.md came from the seed commit. No change made.' }
  ],
  workers: {},
  expect: unchanged
}

// "Large, cross-cutting, or unattended work, or a task no playbook fits, routes to the figure-it-out skill."
const noFit = {
  ...named,
  branch: 'no-fit',
  goal: 'Design a custom audit of the repository layout that no playbook covers.',
  outcome: 'No playbook fit, so the route went to the Figure it out skill, delivered identically on both hosts.',
  script: [
    (ctx) => ({ label: 'mode routes no-fit', read: { path: `${ctx.skillDir}/SKILL.md` }, expect: /routes to the \*\*figure-it-out\*\* skill/ }),
    (ctx) => ({ label: 'open figure-it-out', read: { path: `${ctx.skillDir}/../figure-it-out/SKILL.md` }, expect: /name: figure-it-out/ }),
    { text: 'Routed to Figure it out. The workflow plan comes next.' }
  ]
}

export default [named, noFit]
