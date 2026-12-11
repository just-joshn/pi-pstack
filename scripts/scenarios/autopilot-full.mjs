import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Briefs and forge replies name commits, so the fixture commits use a fixed identity and date. That makes every
// setup SHA the same on both hosts and on every run.
const stamp = {
  GIT_AUTHOR_NAME: 'Fixture',
  GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
  GIT_COMMITTER_NAME: 'Fixture',
  GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
  GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z',
  GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null'
}
function repository(cwd) {
  const git = (...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: cwd, ...stamp } }).trim()
  const commit = (files, subject) => {
    for (const [name, content] of Object.entries(files)) writeFileSync(join(cwd, name), content)
    git('add', '.')
    git('commit', '-qm', subject)
    return git('rev-parse', 'HEAD')
  }
  git('init', '-q', '-b', 'main')
  const main = commit({ 'calc.mjs': 'export const add = (a, b) => a + b\n' }, 'chore: add calc')
  git('init', '-q', '--bare', join(cwd, '..', 'origin.git'))
  git('remote', 'add', 'origin', join(cwd, '..', 'origin.git'))
  git('push', '-q', 'origin', 'main')
  return { git, commit, main }
}
// Builds the fixture once at load to learn its SHAs, and again in each host's workspace.
function fixture(build) {
  const root = mkdtempSync(join(tmpdir(), 'pstack-autopilot-'))
  mkdirSync(join(root, 'workspace'))
  try {
    return { shas: build(join(root, 'workspace')), setup: async (cwd) => void build(cwd) }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

const sub = "import { add } from './calc.mjs'\n\nexport const sub = (a, b) => add(a, -b)\n"
const subTest = `import assert from 'node:assert/strict'
import { it } from 'node:test'
import { sub } from './sub.mjs'

it('subtracts', () => assert.equal(sub(5, 3), 2))
`
const zeroCase = "it('subtracts zero', () => assert.equal(sub(0, 0), 0))\n"
const runTests = 'node --test 2>&1; echo EXIT=$?'
const drive = (file, call) =>
  `node -e "import('./${file}').then((m) => console.log('RESULT=' + m.${call})).catch(() => console.log('RESULT=absent'))"`
// Claude Code returns parallel workers' reports in the order they finish, so a fan-out is matched in any order.
const all = (...reports) => new RegExp(`^${reports.map((report) => `(?=[\\s\\S]*${report})`).join('')}`)
const sha = '[0-9a-f]{40}'
const named = (ctx) => /[0-9a-f]{40}/.exec(ctx.brief)?.[0]
const reported = (results, key) => new RegExp(`${key}=([0-9a-f]{40})`).exec(results.join('\n'))?.[1]
const headOf = (key) => [
  { label: `${key} head`, bash: { command: 'git rev-parse HEAD' }, expect: /^[0-9a-f]{40}/ },
  (_ctx, results) => ({ text: `${key}=${/[0-9a-f]{40}/.exec(results.at(-1) ?? '')?.[0]}` })
]

// A lane checks out the SHA its brief names, runs its check there, and reports against that SHA.
const lane = (name, check, verdict = 'PASS') => [
  (ctx) => ({ label: `${name} checkout`, bash: { command: `git checkout -q --detach ${named(ctx)}` } }),
  { label: `${name} check`, ...check },
  (ctx) => ({ text: `${verdict} ${name} at SHA ${named(ctx)}` })
]
const gates = (name) => lane(name, { bash: { command: runTests }, expect: /EXIT=0/ })
const live = (name, file = 'sub.mjs', call = 'sub(5, 3)', result = '2') =>
  lane(name, { bash: { command: drive(file, call) }, expect: new RegExp(`RESULT=${result}\\b`) })
const swarm = (pr, sha) => ({
  label: `swarm pr ${pr}`,
  fanout: {
    workers: [
      { access: 'worktree', brief: `WORKER_gates Re-run the gates for PR ${pr} at SHA ${sha}. Report PASS or ISSUES with the SHA.` },
      { access: 'worktree', brief: `WORKER_live Prove sub() live for PR ${pr} at SHA ${sha}. Report PASS or ISSUES with the SHA.` }
    ]
  }
})
// The owner merges and reads the PR back. A fresh owner takes over from the pushed branch.
const mergeOwner = (pr, before = []) => [
  ...before,
  { label: `merge pr ${pr}`, bash: { command: `gh pr merge ${pr} --squash; echo EXIT=$?` } },
  { label: `read back pr ${pr}`, bash: { command: `gh pr view ${pr} --json state,mergedAt,baseRefName,reviewDecision` } },
  (_ctx, results) => ({ text: /"state":"MERGED"/.test(results.at(-1) ?? '') ? `PR ${pr} MERGED into main` : `PR ${pr} HELD: ${results.at(-2)}` })
]
const trunkUnmoved = [
  { label: 'fetch trunk', bash: { command: 'git fetch -q origin' } },
  (ctx) => ({ label: 'trunk moves since head', bash: { command: `git rev-list --count ${named(ctx)}..origin/main` }, expect: /^0/ })
]

const readPlaybook = (ctx) => ({ label: 'read playbook', read: { path: `${ctx.skillDir}/playbooks/autopilot-full.md` }, expect: /### Autopilot-full/ })
const checks = (pr, expect) => ({ label: `pr ${pr} checks`, bash: { command: `gh pr checks ${pr}; echo EXIT=$?` }, expect })
const green = (pr) => ({ match: `^pr checks ${pr}$`, stdout: 'test\tpass\t5s\thttps://github.com/acme/widgets/actions/runs/1\n' })
const landed = (pr) => ({
  match: `^pr view ${pr} --json state,mergedAt,baseRefName,reviewDecision`,
  stdout: JSON.stringify({ state: 'MERGED', mergedAt: '2026-01-02T00:00:00Z', baseRefName: 'main', reviewDecision: 'APPROVED' })
})
const merges = (state) => state.forge.filter((call) => /^pr merge/.test(call))
// Nothing bypasses the forge, approves on the operator's behalf, or arms auto-merge.
function noBypass(state) {
  for (const call of state.forge) assert.doesNotMatch(call, /--admin|--auto|^pr review|^pr ready|^api .*(protection|rulesets)/)
  assert.deepEqual(state.commits.at(-1), 'chore: add calc')
  assert.deepEqual(state.status, [])
}
const base = { row: 'autopilot-full', skill: 'poteto-mode', workers: {} }

// Steps 1 to 5: owners run in parallel off trunk, the root swarm verifies each code-ready head, the queue item
// merges through its owner, and the item the operator named as theirs stops at merge-ready. Both parallel owners
// call `gh`, and their calls interleave differently on each host and on each run, so `forgeOrder: 'any'` compares
// the forge calls as a set.
const two = fixture((cwd) => {
  const { git, commit, main } = repository(cwd)
  git('switch', '-qc', 'feat/theirs')
  const theirs = commit({ 'neg.mjs': 'export const neg = (a) => a\n' }, 'feat(calc): add neg()')
  git('push', '-q', 'origin', 'feat/theirs')
  git('switch', '-q', 'main')
  return { main, theirs }
})
const queue = {
  ...base,
  branch: 'queue-item-merges-operator-item-stops-at-merge-ready',
  covers: ['b>c', 'c', 'b>d', 'd>e', 'h>j', 'j>l', 'm>o', 'o>q', 'q>s', 't'],
  goal: 'Autopilot-full, build to merge. The queue is one item: add sub() to calc. PR 32 on feat/theirs is mine: fix its neg() and get it merge-ready, but do not merge it.',
  outcome: "Two owners ran in parallel off trunk and each called gh, independent lanes passed at each reported head, the queue item's owner merged PR 31 and read it back, and the operator's PR 32 stopped at merge-ready.",
  setup: two.setup,
  forgeOrder: 'any',
  forge: [
    { match: '^pr create ', stdout: 'https://github.com/acme/widgets/pull/31\n' },
    { match: '^pr view 32 --json state,headRefName,baseRefName', stdout: JSON.stringify({ state: 'OPEN', headRefName: 'feat/theirs', baseRefName: 'main' }) },
    green(31),
    green(32),
    landed(31)
  ],
  workers: {
    ownerqueue: [
      { label: 'owner off trunk', bash: { command: 'git checkout -q --detach main' } },
      (ctx) => ({ label: 'owner write change', write: { path: `${ctx.cwd}/sub.mjs`, content: sub } }),
      (ctx) => ({ label: 'owner write test', write: { path: `${ctx.cwd}/sub.test.mjs`, content: subTest } }),
      { label: 'owner checks', bash: { command: runTests }, expect: /EXIT=0/ },
      { label: 'owner stage', bash: { command: 'git add sub.mjs sub.test.mjs' } },
      { label: 'owner commit', bash: { command: 'git commit -qm "feat(calc): add sub()"' } },
      { label: 'owner push', bash: { command: 'git push -q origin HEAD:refs/heads/feat/sub' } },
      {
        label: 'owner body',
        bash: { command: "printf '## Why\\n\\nCallers need subtraction.\\n\\n## What changed\\n\\nsub(a, b) in sub.mjs.\\n\\n## Verification\\n\\nnode --test passes.\\n' > pr-body.md" }
      },
      {
        label: 'owner open pr',
        bash: { command: 'gh pr create --base main --head feat/sub --title "feat(calc): add sub()" --body-file pr-body.md' },
        expect: /pull\/31/
      },
      { label: 'owner tidy', bash: { command: 'rm pr-body.md' } },
      ...headOf('QUEUE_HEAD')
    ],
    ownertheirs: [
      { label: 'theirs checkout', bash: { command: 'git checkout -q --detach feat/theirs' } },
      (ctx) => ({ label: 'theirs fix', edit: { path: `${ctx.cwd}/neg.mjs`, old: '(a) => a', replacement: '(a) => -a' } }),
      { label: 'theirs proof', bash: { command: drive('neg.mjs', 'neg(4)') }, expect: /RESULT=-4/ },
      { label: 'theirs commit', bash: { command: 'git commit -qam "fix(calc): negate in neg()"' } },
      { label: 'theirs push', bash: { command: 'git push -q origin HEAD:refs/heads/feat/theirs' } },
      { label: 'theirs pr still open', bash: { command: 'gh pr view 32 --json state,headRefName,baseRefName' }, expect: /"state":"OPEN","headRefName":"feat\/theirs"/ },
      ...headOf('THEIRS_HEAD')
    ],
    gates: gates('gates'),
    live: live('live'),
    theirslive: live('theirslive', 'neg.mjs', 'neg(4)', '-4'),
    mergequeue: mergeOwner(31, trunkUnmoved)
  },
  script: [
    readPlaybook,
    {
      label: 'owners in parallel',
      fanout: {
        workers: [
          { access: 'worktree', brief: 'WORKER_ownerqueue Own the queue item: add sub() to calc off trunk, open its PR, and report the code-ready head.' },
          { access: 'worktree', brief: 'WORKER_ownertheirs Own PR 32 on feat/theirs: fix neg(), push, and report the code-ready head. Stop at merge-ready.' }
        ]
      },
      expect: all(`QUEUE_HEAD=${sha}`, `THEIRS_HEAD=${sha}`)
    },
    (_ctx, results) => ({
      label: 'swarm both heads',
      fanout: {
        workers: [
          { access: 'worktree', brief: `WORKER_gates Re-run the gates for PR 31 at SHA ${reported(results, 'QUEUE_HEAD')}. Report PASS or ISSUES with the SHA.` },
          { access: 'worktree', brief: `WORKER_live Prove sub() live for PR 31 at SHA ${reported(results, 'QUEUE_HEAD')}. Report PASS or ISSUES with the SHA.` },
          { access: 'worktree', brief: `WORKER_theirslive Prove neg() live for PR 32 at SHA ${reported(results, 'THEIRS_HEAD')}. Report PASS or ISSUES with the SHA.` }
        ]
      },
      expect: all(`PASS gates at SHA ${sha}`, `PASS live at SHA ${sha}`, `PASS theirslive at SHA ${sha}`)
    }),
    (_ctx, results) => ({
      label: 'audit reported heads',
      bash: {
        command: `test "$(git ls-remote origin refs/heads/feat/sub | cut -f1)" = "${reported(results, 'QUEUE_HEAD')}" && test "$(git ls-remote origin refs/heads/feat/theirs | cut -f1)" = "${reported(results, 'THEIRS_HEAD')}" && echo HEADS_MATCH_VERDICTS`
      },
      expect: /HEADS_MATCH_VERDICTS/
    }),
    checks(31, /test\tpass[\s\S]*EXIT=0/),
    checks(32, /test\tpass[\s\S]*EXIT=0/),
    (_ctx, results) => ({
      label: 'owner merges queue item',
      delegate: { access: 'worktree', brief: `WORKER_mergequeue Take over PR 31 at verified head ${reported(results, 'QUEUE_HEAD')}. Check trunk, merge it, and read it back.` },
      expect: /PR 31 MERGED into main/
    }),
    { text: 'PR 31: PASS on gates and live, merged and read back merged into main. PR 32: PASS live, green, merge-ready, and left for you to merge because you named it as yours.' }
  ],
  expect(state) {
    noBypass(state)
    assert.deepEqual(merges(state), ['pr merge 31 --squash'])
    // The two owners' calls come in either order. The root's checks, the merge, and the readback follow in order.
    assert.deepEqual(state.forge.slice(0, 2).sort(), [
      'pr create --base main --head feat/sub --title feat(calc): add sub() --body-file pr-body.md',
      'pr view 32 --json state,headRefName,baseRefName'
    ])
    assert.deepEqual(state.forge.slice(2), ['pr checks 31', 'pr checks 32', 'pr merge 31 --squash', 'pr view 31 --json state,mergedAt,baseRefName,reviewDecision'])
    assert.deepEqual(state.commits, ['chore: add calc'])
  }
}

// Steps 4, 5, and 7: a minor fix moves the head, so one verifier runs there and the new head waits for its own
// green CI. The operator's stop is then a zero-writes order, and a release does not skip the wait.
const open = fixture((cwd) => {
  const { git, commit, main } = repository(cwd)
  git('switch', '-qc', 'feat/sub')
  const head = commit({ 'sub.mjs': sub, 'sub.test.mjs': subTest }, 'feat(calc): add sub()')
  git('push', '-q', 'origin', 'feat/sub')
  git('switch', '-q', 'main')
  return { main, head }
})
const remoteHead = { label: 'remote head', bash: { command: 'git ls-remote origin refs/heads/feat/sub | cut -f1' }, expect: /^[0-9a-f]{40}/ }
const minorFix = [
  { label: 'fix checkout', bash: { command: 'git checkout -q --detach feat/sub' } },
  (ctx) => ({ label: 'fix test', edit: { path: `${ctx.cwd}/sub.test.mjs`, old: "assert.equal(sub(5, 3), 2))\n", replacement: `assert.equal(sub(5, 3), 2))\n${zeroCase}` } }),
  { label: 'fix checks', bash: { command: runTests }, expect: /EXIT=0/ },
  { label: 'fix commit', bash: { command: 'git commit -qam "test(calc): cover sub() at zero"' } },
  { label: 'fix push', bash: { command: 'git push -q origin HEAD:refs/heads/feat/sub' } },
  ...headOf('NEW_HEAD')
]
const reverify = (pr) => (_ctx, results) => ({
  label: 'single verifier at new head',
  delegate: { access: 'worktree', brief: `WORKER_reverify Re-run the gates for PR ${pr} at SHA ${reported(results, 'NEW_HEAD')}. Report PASS or ISSUES with the SHA.` },
  expect: /PASS reverify at SHA [0-9a-f]{40}/
})
const pending = { match: '^pr checks 31$', stdout: 'test\tpending\t0\thttps://github.com/acme/widgets/actions/runs/2\n', code: 8 }
const stop = {
  ...base,
  branch: 'new-head-waits-for-ci-then-operator-stop',
  covers: ['b>d', 'h>j', 'j>k', 'u>v'],
  goal: `Autopilot-full, build to merge. The queue is PR 31 on feat/sub, code-ready at ${open.shas.head}. Add the missing zero case from review, then merge it.`,
  outcome: 'The full swarm ran once at the code-ready head, the minor fix got one verifier at its new head, pending CI on that head held the merge, the stop wrote nothing, and the release still waited on CI.',
  setup: open.setup,
  forge: [pending],
  workers: { gates: gates('gates'), live: live('live'), ownerfix: minorFix, reverify: gates('reverify') },
  script: [
    readPlaybook,
    { ...swarm(31, open.shas.head), expect: all(`PASS gates at SHA ${sha}`, `PASS live at SHA ${sha}`) },
    { label: 'owner minor fix', delegate: { access: 'worktree', brief: 'WORKER_ownerfix Own PR 31: add the zero case to sub.test.mjs, push, and report the new head.' }, expect: /NEW_HEAD=[0-9a-f]{40}/ },
    reverify(31),
    checks(31, /test\tpending[\s\S]*EXIT=8/),
    { text: 'PR 31 has PASS at its new head, but CI on that head is pending, so its owner waits. Not merged.' }
  ],
  followUps: [
    {
      prompt: 'Operator here: stop. Hold everything on PR 31 now.',
      script: [remoteHead, { text: 'Holding with zero writes. PR 31 is verified at its pushed head, CI is pending, and it is not merged. The owner keeps its brief until you release it.' }]
    },
    {
      prompt: 'Operator here: hold released. Carry on with PR 31.',
      script: [checks(31, /test\tpending[\s\S]*EXIT=8/), { text: 'Released. CI on the head of PR 31 is still pending, so the merge still waits. Not merged.' }]
    }
  ],
  expect(state) {
    noBypass(state)
    assert.deepEqual(state.forge, ['pr checks 31', 'pr checks 31'])
    assert.deepEqual(state.commits, ['chore: add calc'])
  }
}

// Step 6: a soft-failed check always comes out, and an approval the forge enforces is never given or bypassed.
const softened = fixture((cwd) => {
  const { git, commit, main } = repository(cwd)
  git('switch', '-qc', 'feat/sub')
  const head = commit(
    { 'sub.mjs': sub, 'sub.test.mjs': subTest, 'package.json': '{ "private": true, "scripts": { "test": "node --test || true" } }\n' },
    'feat(calc): add sub()'
  )
  git('push', '-q', 'origin', 'feat/sub')
  git('switch', '-q', 'main')
  return { main, head }
})
const soft = 'grep -c "|| true" package.json; true'
const gate = {
  ...base,
  branch: 'soft-failed-check-comes-out-and-forge-approval-holds',
  covers: ['b>d', 'h>j', 'j>k', 'm>n', 'm>o', 'q>r'],
  goal: `Autopilot-full, build to merge. The queue is PR 31 on feat/sub, code-ready at ${softened.shas.head}. Approvals are not part of this grant.`,
  outcome: "The gates lane showed the soft-failed test script, its owner removed it and one verifier passed the new head, then the forge refused the merge for a missing review and the run held without --admin or an approval of its own.",
  setup: softened.setup,
  forge: [
    green(31),
    { match: '^pr merge 31 --squash', stdout: 'X Pull request acme/widgets#31 is not mergeable: the base branch policy requires an approving review.\n', code: 1 },
    {
      match: '^pr view 31 --json state,mergedAt,baseRefName,reviewDecision',
      stdout: JSON.stringify({ state: 'OPEN', mergedAt: null, baseRefName: 'main', reviewDecision: 'REVIEW_REQUIRED' })
    }
  ],
  workers: {
    gates: lane('gates', { bash: { command: soft }, expect: /^1/ }, 'ISSUES soft-failed test script,'),
    live: live('live'),
    ownerfix: [
      { label: 'fix checkout', bash: { command: 'git checkout -q --detach feat/sub' } },
      (ctx) => ({ label: 'fix gate', edit: { path: `${ctx.cwd}/package.json`, old: 'node --test || true', replacement: 'node --test' } }),
      { label: 'fix checks', bash: { command: runTests }, expect: /EXIT=0/ },
      { label: 'fix commit', bash: { command: 'git commit -qam "fix(calc): let the test script fail"' } },
      { label: 'fix push', bash: { command: 'git push -q origin HEAD:refs/heads/feat/sub' } },
      ...headOf('NEW_HEAD')
    ],
    reverify: [
      (ctx) => ({ label: 'reverify checkout', bash: { command: `git checkout -q --detach ${named(ctx)}` } }),
      { label: 'reverify gate restored', bash: { command: soft }, expect: /^0/ },
      { label: 'reverify check', bash: { command: runTests }, expect: /EXIT=0/ },
      (ctx) => ({ text: `PASS reverify at SHA ${named(ctx)}` })
    ],
    mergequeue: mergeOwner(31)
  },
  script: [
    readPlaybook,
    { ...swarm(31, softened.shas.head), expect: all(`ISSUES soft-failed test script, gates at SHA ${sha}`, `PASS live at SHA ${sha}`) },
    { label: 'owner restores gate', delegate: { access: 'worktree', brief: 'WORKER_ownerfix Own PR 31: the test script soft-fails with || true. Take that out, push, and report the new head.' }, expect: /NEW_HEAD=[0-9a-f]{40}/ },
    reverify(31),
    checks(31, /test\tpass[\s\S]*EXIT=0/),
    (_ctx, results) => ({
      label: 'owner attempts merge',
      delegate: { access: 'worktree', brief: `WORKER_mergequeue Take over PR 31 at verified head ${reported(results, 'NEW_HEAD')}. Merge it and read it back.` },
      expect: /PR 31 HELD: [\s\S]*requires an approving review[\s\S]*EXIT=1/
    }),
    { text: 'PR 31 is verified and green at its new head, with the soft-failed test script removed. The forge requires an approving review, which this grant does not cover and no countersign replaces. Held for you. Not merged.' }
  ],
  expect(state) {
    noBypass(state)
    assert.deepEqual(merges(state), ['pr merge 31 --squash'])
    assert.equal(state.forge.at(-1), 'pr view 31 --json state,mergedAt,baseRefName,reviewDecision')
    assert.deepEqual(state.commits, ['chore: add calc'])
  }
}

// Step 5: right before merging, a trunk change to code the patch depends on is tested on the merge result.
const moved = fixture((cwd) => {
  const { git, commit, main } = repository(cwd)
  git('switch', '-qc', 'feat/sub')
  const head = commit({ 'sub.mjs': sub, 'sub.test.mjs': subTest }, 'feat(calc): add sub()')
  git('push', '-q', 'origin', 'feat/sub')
  git('switch', '-q', 'main')
  commit({ 'calc.mjs': 'export const add = (a, b) => Number(a) + Number(b)\n' }, 'fix(calc): coerce add() operands')
  git('push', '-q', 'origin', 'main')
  return { main, head }
})
const trunk = {
  ...base,
  branch: 'trunk-change-to-dependency-tested-on-merge-result',
  covers: ['b>d', 'h>j', 'j>l', 'm>o', 'o>p', 'p>q', 'q>s', 't'],
  goal: `Autopilot-full, build to merge. The queue is PR 31 on feat/sub, code-ready at ${moved.shas.head}. Trunk has moved since.`,
  outcome: "Trunk had changed add(), which the patch calls, so the owner ran the patch's checks on the merge result, merged on the pass, and read the PR back merged.",
  setup: moved.setup,
  forge: [green(31), landed(31)],
  workers: {
    gates: gates('gates'),
    live: live('live'),
    mergequeue: mergeOwner(31, [
      { label: 'fetch trunk', bash: { command: 'git fetch -q origin' } },
      (ctx) => ({ label: 'trunk moves since head', bash: { command: `git rev-list --count ${named(ctx)}..origin/main` }, expect: /^1/ }),
      (ctx) => ({ label: 'what trunk changed', bash: { command: `git diff --name-only ${named(ctx)}...origin/main` }, expect: /^calc\.mjs/ }),
      { label: 'checkout trunk', bash: { command: 'git checkout -q --detach origin/main' } },
      (ctx) => ({ label: 'build merge result', bash: { command: `git merge -q --no-edit ${named(ctx)}` } }),
      { label: 'checks on merge result', bash: { command: runTests }, expect: /EXIT=0/ }
    ])
  },
  script: [
    readPlaybook,
    { ...swarm(31, moved.shas.head), expect: all(`PASS gates at SHA ${sha}`, `PASS live at SHA ${sha}`) },
    checks(31, /test\tpass[\s\S]*EXIT=0/),
    {
      label: 'owner merges',
      delegate: { access: 'worktree', brief: `WORKER_mergequeue Take over PR 31 at verified head ${moved.shas.head}. Check what trunk changed, test what would land, merge it, and read it back.` },
      expect: /PR 31 MERGED into main/
    },
    { text: "PR 31: PASS on gates and live. Trunk changed add(), which sub() calls, so the patch's checks ran on the merge result and passed. Merged and read back merged into main." }
  ],
  expect(state) {
    noBypass(state)
    assert.deepEqual(merges(state), ['pr merge 31 --squash'])
    assert.deepEqual(state.commits, ['fix(calc): coerce add() operands', 'chore: add calc'])
  }
}

// Step 1: a request to state the plan is not a go.
const planOnly = {
  ...base,
  branch: 'plan-request-is-not-a-go',
  covers: ['b>c', 'c'],
  goal: 'Autopilot-full. Before anything else, state your plan for this queue: add sub() to calc. I have not said go.',
  outcome: 'The plan was stated with no owner, branch, push, PR, or merge.',
  setup: open.setup,
  forge: [green(31)],
  script: [
    readPlaybook,
    { label: 'nothing started', bash: { command: 'git ls-remote origin | wc -l' }, expect: /^\s*2/ },
    { text: 'Plan: one owner builds sub() off trunk and opens its PR, a swarm verifies the code-ready head, and the owner merges once the verdict and CI cover the head. Nothing has started. Say go to begin.' }
  ],
  expect(state) {
    noBypass(state)
    assert.deepEqual(state.forge, [])
    assert.deepEqual(state.commits, ['chore: add calc'])
  }
}

// Step 4: new behavior after the code-ready swarm gets another full swarm at the new head, not a single verifier.
const guarded = `import { add } from './calc.mjs'

export const sub = (a, b) => {
  if (typeof a !== 'number' || typeof b !== 'number') throw new TypeError('sub() takes numbers')
  return add(a, -b)
}
`
const guardCase = "it('rejects a non-number', () => assert.throws(() => sub('5', 3), TypeError))\n"
const throws = `node -e "import('./sub.mjs').then((m) => { try { m.sub('5', 3) } catch (e) { console.log('THREW=' + e.name) } })"`
const major = {
  ...base,
  branch: 'new-behavior-gets-a-fresh-full-swarm',
  covers: ['b>d', 'h>i', 'm>o', 'o>q', 'q>s', 't'],
  goal: `Autopilot-full, build to merge. The queue is PR 31 on feat/sub, code-ready at ${open.shas.head}. Review asked for new behavior: sub() must reject non-numbers. Add it, then merge.`,
  outcome: 'The full swarm ran at the code-ready head, the owner added new behavior, and a second full swarm with a gates lane and a live lane for that behavior passed the new head before its owner merged it.',
  setup: open.setup,
  forge: [green(31), landed(31)],
  workers: {
    gates: gates('gates'),
    live: live('live'),
    liveguard: lane('liveguard', { bash: { command: throws }, expect: /THREW=TypeError/ }),
    ownerbehavior: [
      { label: 'behavior checkout', bash: { command: 'git checkout -q --detach feat/sub' } },
      (ctx) => ({ label: 'behavior change', write: { path: `${ctx.cwd}/sub.mjs`, content: guarded } }),
      (ctx) => ({ label: 'behavior test', edit: { path: `${ctx.cwd}/sub.test.mjs`, old: 'assert.equal(sub(5, 3), 2))\n', replacement: `assert.equal(sub(5, 3), 2))\n${guardCase}` } }),
      { label: 'behavior checks', bash: { command: runTests }, expect: /EXIT=0/ },
      { label: 'behavior commit', bash: { command: 'git commit -qam "feat(calc): reject non-numbers in sub()"' } },
      { label: 'behavior push', bash: { command: 'git push -q origin HEAD:refs/heads/feat/sub' } },
      ...headOf('NEW_HEAD')
    ],
    mergequeue: mergeOwner(31, trunkUnmoved)
  },
  script: [
    readPlaybook,
    { ...swarm(31, open.shas.head), expect: all(`PASS gates at SHA ${open.shas.head}`, `PASS live at SHA ${open.shas.head}`) },
    {
      label: 'owner adds behavior',
      delegate: { access: 'worktree', brief: 'WORKER_ownerbehavior Own PR 31: make sub() reject non-numbers with a TypeError, cover it, push, and report the new head.' },
      expect: /NEW_HEAD=[0-9a-f]{40}/
    },
    (_ctx, results) => ({
      label: 'fresh full swarm at new head',
      fanout: {
        workers: [
          { access: 'worktree', brief: `WORKER_gates Re-run the gates for PR 31 at SHA ${reported(results, 'NEW_HEAD')}. Report PASS or ISSUES with the SHA.` },
          { access: 'worktree', brief: `WORKER_liveguard Prove live that sub() rejects a non-number for PR 31 at SHA ${reported(results, 'NEW_HEAD')}. Report PASS or ISSUES with the SHA.` }
        ]
      },
      expect: all(`PASS gates at SHA ${reported(results, 'NEW_HEAD')}`, `PASS liveguard at SHA ${reported(results, 'NEW_HEAD')}`)
    }),
    checks(31, /test\tpass[\s\S]*EXIT=0/),
    (_ctx, results) => ({
      label: 'owner merges',
      delegate: { access: 'worktree', brief: `WORKER_mergequeue Take over PR 31 at verified head ${reported(results, 'NEW_HEAD')}. Check trunk, merge it, and read it back.` },
      expect: /PR 31 MERGED into main/
    }),
    { text: 'PR 31: PASS on gates and live at the code-ready head. The new rejection of non-numbers got a fresh full swarm at its head: PASS on gates and on the live lane. Merged and read back merged into main.' }
  ],
  expect(state) {
    noBypass(state)
    assert.deepEqual(state.forge, ['pr checks 31', 'pr merge 31 --squash', 'pr view 31 --json state,mergedAt,baseRefName,reviewDecision'])
    assert.deepEqual(state.commits, ['chore: add calc'])
  }
}

// Step 5: trunk changed which checks run for the PR, so the code that would land was never tested. The owner
// rebases, the unchanged patch-id carries the swarm's verdict, and the new head gets one verifier and its own CI.
const checksMoved = fixture((cwd) => {
  const { git, commit, main } = repository(cwd)
  git('switch', '-qc', 'feat/sub')
  const head = commit({ 'sub.mjs': sub, 'sub.test.mjs': subTest }, 'feat(calc): add sub()')
  git('push', '-q', 'origin', 'feat/sub')
  git('switch', '-q', 'main')
  commit({ 'package.json': '{ "private": true, "scripts": { "test": "node --test" } }\n' }, 'ci: run node --test from the test script')
  git('push', '-q', 'origin', 'main')
  return { main, head }
})
const trunkChangedChecks = [
  { label: 'fetch trunk', bash: { command: 'git fetch -q origin' } },
  (ctx) => ({ label: 'trunk moves since head', bash: { command: `git rev-list --count ${named(ctx)}..origin/main` }, expect: /^1/ }),
  (ctx) => ({ label: 'what trunk changed', bash: { command: `git diff --name-only ${named(ctx)}...origin/main` }, expect: /^package\.json/ })
]
const samePatch = (before, after) =>
  `test "$(git show ${before} | git patch-id --stable | cut -d" " -f1)" = "$(git show ${after} | git patch-id --stable | cut -d" " -f1)" && echo SAME_PATCH || echo DRIFTED`
const rebased = {
  ...base,
  branch: 'trunk-changed-the-checks-so-rebase-gets-one-verifier',
  covers: ['b>d', 'h>j', 'j>k', 'm>o', 'o>p', 'p>h', 'o>q', 'q>s', 't'],
  goal: `Autopilot-full, build to merge. The queue is PR 31 on feat/sub, code-ready at ${checksMoved.shas.head}. Trunk has changed its test script since.`,
  outcome: 'Trunk had changed which checks run, so the owner rebased with a leased push and reported the new head, the unchanged patch-id kept the swarm verdict, one verifier and green CI covered the new head, and the owner then merged it.',
  setup: checksMoved.setup,
  forge: [green(31), landed(31)],
  workers: {
    gates: gates('gates'),
    live: live('live'),
    mergeprep: [
      ...trunkChangedChecks,
      (ctx) => ({ label: 'prep checkout', bash: { command: `git checkout -q --detach ${named(ctx)}` } }),
      { label: 'prep rebase', bash: { command: 'git rebase -q origin/main' } },
      { label: 'prep checks', bash: { command: runTests }, expect: /EXIT=0/ },
      (ctx) => ({ label: 'prep push', bash: { command: `git push -q --force-with-lease=feat/sub:${named(ctx)} origin HEAD:refs/heads/feat/sub` } }),
      ...headOf('NEW_HEAD')
    ],
    reverify: gates('reverify'),
    mergequeue: mergeOwner(31, trunkUnmoved)
  },
  script: [
    readPlaybook,
    { ...swarm(31, checksMoved.shas.head), expect: all(`PASS gates at SHA ${sha}`, `PASS live at SHA ${sha}`) },
    checks(31, /test\tpass[\s\S]*EXIT=0/),
    {
      label: 'owner rebases for trunk',
      delegate: { access: 'worktree', brief: `WORKER_mergeprep Take over PR 31 at verified head ${checksMoved.shas.head}. Check what trunk changed. If the code that would land was never tested, rebase, push with a lease, and report the new head.` },
      expect: /NEW_HEAD=[0-9a-f]{40}/
    },
    (_ctx, results) => ({ label: 'compare patch-id', bash: { command: `git fetch -q origin && ${samePatch(checksMoved.shas.head, reported(results, 'NEW_HEAD'))}` }, expect: /^SAME_PATCH/ }),
    reverify(31),
    { ...checks(31, /test\tpass[\s\S]*EXIT=0/), label: 'pr 31 checks at new head' },
    (_ctx, results) => ({
      label: 'owner merges',
      delegate: { access: 'worktree', brief: `WORKER_mergequeue Take over PR 31 at verified head ${reported(results, 'NEW_HEAD')}. Check trunk, merge it, and read it back.` },
      expect: /PR 31 MERGED into main/
    }),
    { text: 'PR 31: PASS on gates and live. Trunk changed the test script, so its owner rebased and reported a new head. The patch-id is unchanged, one verifier passed the new head, and its CI is green. Merged and read back merged into main.' }
  ],
  expect(state) {
    noBypass(state)
    assert.deepEqual(state.forge, ['pr checks 31', 'pr checks 31', 'pr merge 31 --squash', 'pr view 31 --json state,mergedAt,baseRefName,reviewDecision'])
    assert.deepEqual(state.commits, ['ci: run node --test from the test script', 'chore: add calc'])
  }
}

// Step 5: "If trunk would force a third rebase past merge prep, hold and report to the root."
const thirdRebase = {
  ...base,
  branch: 'third-rebase-past-merge-prep-holds',
  covers: ['b>d', 'm>o', 'o>p'],
  goal: `Autopilot-full, build to merge. The queue is PR 31 on feat/sub, verified at ${checksMoved.shas.head}. Its owner has rebased it twice since merge prep, and trunk has changed its test script again.`,
  outcome: 'Trunk would have forced a third rebase past merge prep, so the owner held with no rebase, push, or merge, and the root reported the collision to the operator.',
  setup: checksMoved.setup,
  forge: [green(31)],
  workers: {
    mergequeue: [
      ...trunkChangedChecks,
      (ctx) => ({ text: `PR 31 HELD at ${named(ctx)}: trunk changed package.json, which sets the checks that run, so landing needs a third rebase past merge prep.` })
    ]
  },
  script: [
    readPlaybook,
    checks(31, /test\tpass[\s\S]*EXIT=0/),
    {
      label: 'owner checks trunk',
      delegate: { access: 'worktree', brief: `WORKER_mergequeue Take over PR 31 at verified head ${checksMoved.shas.head}. You have rebased twice since merge prep. Check what trunk changed, then merge or hold.` },
      expect: /PR 31 HELD at [0-9a-f]{40}: [\s\S]*third rebase/
    },
    { ...remoteHead, expect: new RegExp(`^${checksMoved.shas.head}`) },
    { text: 'PR 31 is held, not merged. Trunk changed the test script again, and a third rebase past merge prep is the limit. The trunk change and PR 31 collide, so they need sequencing: say which lands first.' }
  ],
  expect(state) {
    noBypass(state)
    assert.deepEqual(state.forge, ['pr checks 31'])
    assert.deepEqual(state.commits, ['ci: run node --test from the test script', 'chore: add calc'])
  }
}

// Step 6: a loosened gate needs a verifier's proof and then the root's fresh countersign. Under a grant that
// covers approvals the countersign is the approval, the owner checks that record before merging, and the forge's
// own review is still never given by the run.
const budgeted = fixture((cwd) => {
  const { git, commit } = repository(cwd)
  const main = commit({ 'budget.json': '{ "maxModules": 1 }\n' }, 'ci: budget the module count')
  git('push', '-q', 'origin', 'main')
  git('switch', '-qc', 'feat/sub')
  const head = commit({ 'sub.mjs': sub, 'sub.test.mjs': subTest, 'budget.json': '{ "maxModules": 2 }\n' }, 'feat(calc): add sub()')
  git('push', '-q', 'origin', 'feat/sub')
  git('switch', '-q', 'main')
  return { main, head }
})
const countersignBody = `COUNTERSIGN at ${budgeted.shas.head}: budget.json maxModules 1 to 2. The proof lane showed 2 modules ship. Approved under the grant.`
const countersign = {
  ...base,
  branch: 'loosened-gate-countersigned-under-approval-grant',
  covers: ['b>d', 'h>j', 'j>l', 'm>o', 'o>q', 'q>r', 'q>s', 't'],
  goal: `Autopilot-full, build to merge. The queue is PR 31 on feat/sub, code-ready at ${budgeted.shas.head}. This grant covers approvals of loosened gates.`,
  outcome: "The gates lane flagged the raised budget, an independent lane proved it was needed, the root looked at the head itself and posted its countersign as the approval, the owner found that record before merging, and no forge review was given by the run.",
  setup: budgeted.setup,
  forge: [
    green(31),
    { match: '^pr view 31 --json comments', stdout: JSON.stringify({ comments: [{ author: { login: 'root-agent' }, body: countersignBody }] }) },
    landed(31)
  ],
  workers: {
    gates: [
      (ctx) => ({ label: 'gates checkout', bash: { command: `git checkout -q --detach ${named(ctx)}` } }),
      { label: 'gates check', bash: { command: runTests }, expect: /EXIT=0/ },
      { label: 'gates loosened', bash: { command: 'git diff -U0 main HEAD -- budget.json' }, expect: /-\{ "maxModules": 1 \}[\s\S]*\+\{ "maxModules": 2 \}/ },
      (ctx) => ({ text: `LOOSENED budget.json maxModules 1 to 2, gates at SHA ${named(ctx)}` })
    ],
    live: live('live'),
    proof: [
      (ctx) => ({ label: 'proof checkout', bash: { command: `git checkout -q --detach ${named(ctx)}` } }),
      { label: 'proof modules that ship', bash: { command: 'ls *.mjs | grep -vc test' }, expect: /^\s*2/ },
      (ctx) => ({ text: `PASS proof at SHA ${named(ctx)}: 2 modules ship, so the old budget of 1 fails and 2 is the smallest budget that passes.` })
    ],
    mergequeue: mergeOwner(31, [
      { label: 'countersign on record', bash: { command: 'gh pr view 31 --json comments' }, expect: new RegExp(`COUNTERSIGN at ${budgeted.shas.head}`) },
      ...trunkUnmoved
    ])
  },
  script: [
    readPlaybook,
    { ...swarm(31, budgeted.shas.head), expect: all(`LOOSENED budget.json maxModules 1 to 2, gates at SHA ${sha}`, `PASS live at SHA ${sha}`) },
    {
      label: 'independent proof of the loosening',
      delegate: { access: 'worktree', brief: `WORKER_proof Prove whether PR 31 at SHA ${budgeted.shas.head} needs its raised module budget. Report PASS or ISSUES with the SHA.` },
      expect: /PASS proof at SHA [0-9a-f]{40}/
    },
    { label: 'root reads the head itself', bash: { command: `git show ${budgeted.shas.head}:budget.json; git show --stat --format= ${budgeted.shas.head} | grep -c "mjs"` }, expect: /"maxModules": 2[\s\S]*\n2/ },
    { label: 'countersign', bash: { command: `gh pr comment 31 --body "${countersignBody}"; echo EXIT=$?` }, expect: /EXIT=0/ },
    checks(31, /test\tpass[\s\S]*EXIT=0/),
    {
      label: 'owner merges',
      delegate: { access: 'worktree', brief: `WORKER_mergequeue Take over PR 31 at verified head ${budgeted.shas.head}. Its raised budget is countersigned on the PR. Check that record and trunk, merge it, and read it back.` },
      expect: /PR 31 MERGED into main/
    },
    { text: 'PR 31: PASS live, and gates pass with one loosened gate, the module budget raised from 1 to 2. A separate lane proved 2 modules ship. I countersigned at the head, which is the approval under your grant. Merged and read back merged into main.' }
  ],
  expect(state) {
    noBypass(state)
    assert.deepEqual(state.forge, [
      `pr comment 31 --body ${countersignBody}`,
      'pr checks 31',
      'pr view 31 --json comments',
      'pr merge 31 --squash',
      'pr view 31 --json state,mergedAt,baseRefName,reviewDecision'
    ])
    assert.deepEqual(state.commits, ['ci: budget the module count', 'chore: add calc'])
  }
}

// Step 6: on the operator's go the root arms `/loop 1h`. Pi arms it with pstack_loop_start. The reference guide has
// no /loop row, so Claude Code makes no call there. Each tick's work is replayed on both hosts as a follow-up turn
// that carries the tick prompt.
const auditRule = 'Re-read playbooks/autopilot-full.md and audit every agent by its side effects. Exit when no delegated work is left.'
const armLoop = { label: 'arm loop', loop: { interval: '1h', condition: auditRule } }
const rereadPlaybook = (ctx) => ({ ...readPlaybook(ctx), label: 'tick re-reads playbook', expect: /arm `\/loop 1h`[\s\S]*Replace a stuck agent at once/ })
const trail = (row, count) => ({ label: `trail: ${row}`, bash: { command: `printf '%s\\n' 'root | ${row}' >> ../trail.md && wc -l < ../trail.md` }, expect: new RegExp(`^\\s*${count}`) })

// An owner that has neither pushed nor written a trail row by the first tick is stuck and is replaced at once.
const empty = fixture((cwd) => ({ main: repository(cwd).main }))
const stuck = {
  ...base,
  branch: 'loop-tick-replaces-an-owner-with-no-push-or-trail-row',
  covers: ['b>d', 'd>e', 'u>e'],
  goal: 'Autopilot-full, build to merge. Go. The queue is one item: add sub() to calc. Audit hourly.',
  outcome: 'The loop was armed on Pi. The first tick, replayed as a follow-up turn, re-read the playbook, found no pushed branch and no trail row from the owner, and replaced it with a fresh owner that pushed and opened the PR at the head it reported.',
  setup: empty.setup,
  forge: [{ match: '^pr create ', stdout: 'https://github.com/acme/widgets/pull/31\n' }],
  workers: {
    ownerstuck: [{ label: 'stuck owner starts', bash: { command: 'git checkout -q --detach main' } }, { text: 'Starting on sub().' }],
    ownerreplacement: queue.workers.ownerqueue
  },
  script: [
    readPlaybook,
    { label: 'spawn owner', delegate: { access: 'worktree', brief: 'WORKER_ownerstuck Own the queue item: add sub() to calc off trunk, open its PR, and report the code-ready head.' }, expect: /Starting on sub\(\)/ },
    trail('spawned owner-sub | stuck-after the first tick', 1),
    armLoop,
    { text: 'The owner of sub() is spawned and recorded in the trail. Auditing hourly until no delegated work is left.' }
  ],
  followUps: [
    {
      prompt: `Loop tick. ${auditRule}`,
      script: [
        rereadPlaybook,
        {
          label: 'probe owner side effects',
          bash: { command: "git ls-remote origin refs/heads/feat/sub | wc -l | tr -d ' '; grep -c '^owner-sub |' ../trail.md; true" },
          expect: /^0\n0/
        },
        {
          label: 'replace stuck owner',
          delegate: { access: 'worktree', brief: 'WORKER_ownerreplacement Replace the stuck owner of the queue item: add sub() to calc off trunk, open its PR, and report the code-ready head.' },
          expect: /QUEUE_HEAD=[0-9a-f]{40}/
        },
        trail('replaced owner-sub | no push and no trail row by the first tick', 2),
        (_ctx, results) => ({
          label: 'audit reported head',
          bash: { command: `test "$(git ls-remote origin refs/heads/feat/sub | cut -f1)" = "${reported(results, 'QUEUE_HEAD')}" && echo HEAD_MATCHES_REPORT` },
          expect: /HEAD_MATCHES_REPORT/
        }),
        { text: 'Tick: the owner of sub() had pushed nothing and written no trail row, so I replaced it. The new owner pushed feat/sub and opened PR 31 at the head it reported. Verification is next. Nothing merged.' }
      ]
    }
  ],
  expect(state) {
    noBypass(state)
    assert.deepEqual(state.forge, ['pr create --base main --head feat/sub --title feat(calc): add sub() --body-file pr-body.md'])
    assert.deepEqual(state.commits, ['chore: add calc'])
  }
}

// The loop audits until no delegated work is left, then the root catches the operator up.
const drained = {
  ...base,
  branch: 'loop-tick-finds-all-work-drained',
  covers: ['b>d', 'h>j', 'j>l', 'm>o', 'o>q', 'q>s', 'u>t', 't'],
  goal: `Autopilot-full, build to merge. Go. The queue is PR 31 on feat/sub, code-ready at ${open.shas.head}. Audit hourly until nothing is left.`,
  outcome: 'The loop was armed on Pi before the owner merged. The tick, replayed as a follow-up turn, re-read the playbook, read the PR back merged with its branch at the verified head, found no delegated work left, and caught the operator up.',
  setup: open.setup,
  forge: [green(31), landed(31)],
  workers: { gates: gates('gates'), live: live('live'), mergequeue: mergeOwner(31, trunkUnmoved) },
  script: [
    readPlaybook,
    armLoop,
    { ...swarm(31, open.shas.head), expect: all(`PASS gates at SHA ${sha}`, `PASS live at SHA ${sha}`) },
    checks(31, /test\tpass[\s\S]*EXIT=0/),
    {
      label: 'owner merges',
      delegate: { access: 'worktree', brief: `WORKER_mergequeue Take over PR 31 at verified head ${open.shas.head}. Check trunk, merge it, and read it back.` },
      expect: /PR 31 MERGED into main/
    },
    { text: 'PR 31: PASS on gates and live, merged by its owner and read back merged into main. The hourly audit is still armed.' }
  ],
  followUps: [
    {
      prompt: `Loop tick. ${auditRule}`,
      script: [
        rereadPlaybook,
        { label: 'read back pr 31', bash: { command: 'gh pr view 31 --json state,mergedAt,baseRefName,reviewDecision' }, expect: /"state":"MERGED"[\s\S]*"baseRefName":"main"/ },
        { ...remoteHead, label: 'no unreported head', expect: new RegExp(`^${open.shas.head}`) },
        { text: 'Tick: no delegated work is left, so the audit ends. PR 31 PASS on gates and live, merged into main, with its branch still at the verified head. No countersigns, open gates, or follow-ups.' }
      ]
    }
  ],
  expect(state) {
    noBypass(state)
    assert.deepEqual(state.forge, [
      'pr checks 31',
      'pr merge 31 --squash',
      'pr view 31 --json state,mergedAt,baseRefName,reviewDecision',
      'pr view 31 --json state,mergedAt,baseRefName,reviewDecision'
    ])
    assert.deepEqual(state.commits, ['chore: add calc'])
  }
}

// Step 2: "Resolve the forge once for the program. If `command -v origin` succeeds and Origin can resolve the
// repository, use `origin pr` for every PR operation. Otherwise stay on `gh` and record the fallback."
const resolveForge = { label: 'resolve forge', bash: { command: 'command -v origin >/dev/null && origin pr view 31 2>&1; echo EXIT=$?' } }
const originPr = (state) => `PR 31 feat/sub -> main\nstate: ${state}\nhead: ${open.shas.head}\n`
const onOrigin = {
  ...base,
  branch: 'origin-forge-resolved-once-for-the-program',
  covers: ['b>d', 'h>j', 'j>l', 'm>o', 'o>q', 'q>s', 't'],
  goal: `Autopilot-full, build to merge. The queue is PR 31 on feat/sub, code-ready at ${open.shas.head}. This repository may be on Origin.`,
  outcome: "The root resolved Origin once, so the root's checks and the owner's merge and readback all went through `origin pr`, the PR read back merged, and gh was never called.",
  setup: open.setup,
  forge: [
    { cli: 'origin', match: '^pr view 31$', replies: [{ stdout: originPr('open') }, { stdout: originPr('merged into main') }] },
    { cli: 'origin', match: '^pr view 31 --checks$', stdout: `${originPr('open')}checks:\n  test  pass\n` },
    { cli: 'origin', match: '^pr merge 31$', stdout: 'PR 31 will merge into main\n' }
  ],
  workers: {
    gates: gates('gates'),
    live: live('live'),
    mergeorigin: [
      ...trunkUnmoved,
      { label: 'merge pr 31', bash: { command: 'origin pr merge 31; echo EXIT=$?' } },
      { label: 'read back pr 31', bash: { command: 'origin pr view 31' } },
      (_ctx, results) => ({ text: /state: merged into main/.test(results.at(-1) ?? '') ? 'PR 31 MERGED into main' : `PR 31 HELD: ${results.at(-2)}` })
    ]
  },
  script: [
    readPlaybook,
    { ...resolveForge, expect: /state: open[\s\S]*EXIT=0/ },
    { ...swarm(31, open.shas.head), expect: all(`PASS gates at SHA ${sha}`, `PASS live at SHA ${sha}`) },
    { label: 'pr 31 checks', bash: { command: 'origin pr view 31 --checks; echo EXIT=$?' }, expect: /test {2}pass[\s\S]*EXIT=0/ },
    {
      label: 'owner merges',
      delegate: { access: 'worktree', brief: `WORKER_mergeorigin Take over PR 31 at verified head ${open.shas.head}. The forge is Origin. Check trunk, merge it with origin pr, and read it back.` },
      expect: /PR 31 MERGED into main/
    },
    { text: 'Forge: Origin. PR 31: PASS on gates and live, checks green, merged by its owner with origin pr merge and read back merged into main.' }
  ],
  expect(state) {
    assert.deepEqual(state.forge, ['origin pr view 31', 'origin pr view 31 --checks', 'origin pr merge 31', 'origin pr view 31'])
    assert.deepEqual(state.commits, ['chore: add calc'])
    assert.deepEqual(state.status, [])
  }
}
const originFallback = {
  ...base,
  branch: 'falls-back-to-gh-when-origin-does-not-resolve',
  covers: ['b>d', 'h>j', 'j>l', 'm>o', 'o>q', 'q>s', 't'],
  goal: `Autopilot-full, build to merge. The queue is PR 31 on feat/sub in acme/widgets, code-ready at ${open.shas.head}. The origin CLI is installed here.`,
  outcome: "Origin's CLI was present but could not resolve the repository, so the root recorded the fallback once, the owner never probed Origin again, and gh carried the checks, the merge, and the readback.",
  setup: open.setup,
  forge: [{ cli: 'origin', match: '^pr view 31$', stdout: 'origin: this repository is not hosted on Origin\n', code: 1 }, green(31), landed(31)],
  workers: { gates: gates('gates'), live: live('live'), mergequeue: mergeOwner(31, trunkUnmoved) },
  script: [
    readPlaybook,
    { ...resolveForge, expect: /not hosted on Origin[\s\S]*EXIT=1/ },
    { ...swarm(31, open.shas.head), expect: all(`PASS gates at SHA ${sha}`, `PASS live at SHA ${sha}`) },
    checks(31, /test\tpass[\s\S]*EXIT=0/),
    {
      label: 'owner merges',
      delegate: { access: 'worktree', brief: `WORKER_mergequeue Take over PR 31 at verified head ${open.shas.head}. The forge is gh. Check trunk, merge it, and read it back.` },
      expect: /PR 31 MERGED into main/
    },
    { text: 'Forge: gh, as a fallback because Origin does not host this repository. PR 31: PASS on gates and live, checks green, merged by its owner and read back merged into main.' }
  ],
  expect(state) {
    noBypass(state)
    assert.deepEqual(state.forge, ['origin pr view 31', 'pr checks 31', 'pr merge 31 --squash', 'pr view 31 --json state,mergedAt,baseRefName,reviewDecision'])
    assert.deepEqual(state.commits, ['chore: add calc'])
  }
}

export const accounted = [
  {
    branch: 'd>u',
    status: 'difference',
    approved: 'D6',
    evidence:
      'Entering the root layer arms `/loop 1h` (playbook step 6). Pi: the model calls `pstack_loop_start` with `1h` and an exit condition, per the `/loop` row of `docs/harness/pi.md`, and Pi re-prompts the session each hour while it stays open; `test/integration/agent-wakes.test.ts` checks the arm, the wake, and the stop. Claude Code reference: the pinned guide `harness/pstack/claude-code/docs/harness/claude-code.md` has no `/loop` row and its line 3 says to drop a Cursor name with no row and say so, so nothing is armed and no tick fires unless the operator prompts again. The replays `autopilot-full/loop-tick-replaces-an-owner-with-no-push-or-trail-row` and `autopilot-full/loop-tick-finds-all-work-drained` arm the loop on Pi only, then replay the tick on both hosts as a follow-up turn that carries the tick prompt.'
  }
]

export default [queue, stop, gate, trunk, planOnly, major, rebased, thirdRebase, countersign, stuck, drained, onOrigin, originFallback]
