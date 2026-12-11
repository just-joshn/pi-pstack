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
  covers: ['b>c', 'c>g', 'g'],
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
  covers: ['b>ac', 'ac'],
  goal: 'Design a custom audit of the repository layout that no playbook covers.',
  outcome: 'No playbook fit, so the route went to the Figure it out skill, delivered identically on both hosts.',
  script: [
    (ctx) => ({ label: 'mode routes no-fit', read: { path: `${ctx.skillDir}/SKILL.md` }, expect: /routes to the \*\*figure-it-out\*\* skill/ }),
    (ctx) => ({ label: 'open figure-it-out', read: { path: `${ctx.skillDir}/../figure-it-out/SKILL.md` }, expect: /name: figure-it-out/ }),
    { text: 'Routed to Figure it out. The workflow plan comes next.' }
  ]
}

export default [named, noFit]

// Every other route is driven by a playbook scenario that starts from /poteto-mode and opens that playbook.
export const accounted = [
  ['b>d', 'bug-fix/fixed'],
  ['b>e', 'prototype/empirical-fork-variants-behind-one-switcher'],
  ['b>f', 'opening-a-pr/ready-pr-off-trunk'],
  ['c>h', 'runtime-forensics/heap-snapshot-retainer-chain'],
  ['h', 'runtime-forensics/heap-snapshot-retainer-chain'],
  ['c>i', 'trace-forensics/mapped-paired-confirmed-then-fix-requested'],
  ['i', 'trace-forensics/mapped-paired-confirmed-then-fix-requested'],
  ['d>j', 'bug-fix/fixed'],
  ['j', 'bug-fix/fixed'],
  ['d>k', 'perf-issue/valid-result-meets-target'],
  ['k', 'perf-issue/valid-result-meets-target'],
  ['d>l', 'hillclimb/predicate-met-after-attempt-floor'],
  ['l', 'hillclimb/predicate-met-after-attempt-floor'],
  ['d>m', 'feature/single-owner'],
  ['m', 'feature/single-owner'],
  ['d>n', 'refactoring/crosses-boundary-architect'],
  ['n', 'refactoring/crosses-boundary-architect'],
  ['d>o', 'visual-parity/zero-diff-per-component'],
  ['o', 'visual-parity/zero-diff-per-component'],
  ['d>p', 'authoring-a-skill/structural-test-cases'],
  ['p', 'authoring-a-skill/structural-test-cases'],
  ['e>q', 'prototype/empirical-fork-variants-behind-one-switcher'],
  ['q', 'prototype/empirical-fork-variants-behind-one-switcher'],
  ['e>r', 'eval/deterministic-checks-decide'],
  ['r', 'eval/deterministic-checks-decide'],
  ['e>s', 'multi-phase-plan/prototype-fork-write-plan-and-stop'],
  ['s', 'multi-phase-plan/prototype-fork-write-plan-and-stop'],
  ['f>t', 'opening-a-pr/ready-pr-off-trunk'],
  ['t', 'opening-a-pr/ready-pr-off-trunk'],
  ['f>u', 'babysit/check'],
  ['u', 'babysit/check'],
  ['f>v', 'shipping/contiguous-run-stops-at-first-gap'],
  ['v', 'shipping/contiguous-run-stops-at-first-gap'],
  ['f>w', 'autonomous-run/commit-advance-discard-plateau-pivot-to-predicate'],
  ['w', 'autonomous-run/commit-advance-discard-plateau-pivot-to-predicate'],
  ['f>x', 'autopilot-full/queue-item-merges-operator-item-stops-at-merge-ready'],
  ['x', 'autopilot-full/queue-item-merges-operator-item-stops-at-merge-ready'],
  ['f>y', 'autopilot-stack/stack-only-dependents-and-stop-at-verified'],
  ['y', 'autopilot-stack/stack-only-dependents-and-stop-at-verified'],
  ['f>z', 'session-pickup/pushed-branch-continue-remaining-execution'],
  ['z', 'session-pickup/pushed-branch-continue-remaining-execution'],
  ['f>aa', 'pause-safely/uncommitted-edits-wip-commit-then-resume'],
  ['aa', 'pause-safely/uncommitted-edits-wip-commit-then-resume'],
  ['f>ab', 'worktree-cleanup/prune-confirmed-hold-wip-pinned-uncertain'],
  ['ab', 'worktree-cleanup/prune-confirmed-hold-wip-pinned-uncertain'],
].map(([branch, evidence]) => ({ branch, status: 'replay', evidence }))
