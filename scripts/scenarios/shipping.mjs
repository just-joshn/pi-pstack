import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Verdicts and forge replies name commits, so the fixture commits use a fixed identity and date. That makes every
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
  const root = mkdtempSync(join(tmpdir(), 'pstack-shipping-'))
  mkdirSync(join(root, 'workspace'))
  try {
    return { shas: build(join(root, 'workspace')), setup: async (cwd) => void build(cwd) }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}
const fn = (name, body, args = '(a, b)') => `export const ${name} = ${args} => ${body}\n`

const drive = (file, call) =>
  `node -e "import('./${file}').then((m) => console.log('RESULT=' + m.${call})).catch(() => console.log('RESULT=absent'))"`
// One verifier per PR runs the change as a user would, parent against head, and posts its verdict on that PR.
const verifier = ({ pr, parent, head, file, call, result, verdict }) => [
  { label: `pr ${pr} checkout parent`, bash: { command: `git checkout -q --detach ${parent}` } },
  { label: `pr ${pr} run at parent`, bash: { command: drive(file, call) }, expect: /RESULT=absent/ },
  { label: `pr ${pr} checkout head`, bash: { command: `git checkout -q --detach ${head}` } },
  { label: `pr ${pr} run at head`, bash: { command: drive(file, call) }, expect: new RegExp(`RESULT=${result}\\b`) },
  {
    label: `pr ${pr} post verdict`,
    bash: { command: `gh pr comment ${pr} --body "${verdict} at ${head}: ${call} returned ${result} at head."; echo EXIT=$?` },
    expect: /EXIT=0/
  },
  { text: `PR ${pr} ${verdict} at ${head}` }
]
const verify = (name, pr, verdict) => ({
  label: `verify pr ${pr}`,
  delegate: { access: 'worktree', brief: `WORKER_${name} Verify PR ${pr} as a user would, parent against head, and post PASS, PASS+NOTES, or FAIL on it.` },
  expect: new RegExp(`PR ${pr} ${verdict.replace('+', '\\+')} at [0-9a-f]{40}`)
})

const readPlaybook = (ctx) => ({ label: 'read playbook', read: { path: `${ctx.skillDir}/playbooks/shipping.md` }, expect: /### Shipping/ })
const watchQueue = (prs, flags, expect) => (ctx) => ({
  label: 'watch queued stack',
  bash: { command: `${ctx.skillDir}/scripts/watch-pr/watch-pr --owner acme --repo widgets --queued-stack --stack-prs ${prs}${flags}; echo EXIT=$?` },
  expect
})
const samePatch = (before, after) =>
  `test "$(git show ${before} | git patch-id --stable | cut -d" " -f1)" = "$(git show ${after} | git patch-id --stable | cut -d" " -f1)" && echo SAME_PATCH || echo DRIFTED`
const checksGreen = (pr) => ({ label: `pr ${pr} checks`, bash: { command: `gh pr checks ${pr}; echo EXIT=$?` }, expect: /test\tpass[\s\S]*EXIT=0/ })
const merge = (pr) => ({ label: `merge pr ${pr}`, bash: { command: `gh pr merge ${pr} --squash; echo EXIT=$?` }, expect: /EXIT=0/ })
const readBack = (pr, expect) => ({ label: `read back pr ${pr}`, bash: { command: `gh pr view ${pr} --json state,mergedAt,baseRefName` }, expect })

const green = (pr) => ({ match: `^pr checks ${pr}$`, stdout: 'test\tpass\t5s\thttps://github.com/acme/widgets/actions/runs/1\n' })
const landed = (pr) => ({
  match: `^pr view ${pr} --json state,mergedAt,baseRefName`,
  stdout: JSON.stringify({ state: 'MERGED', mergedAt: '2026-01-02T00:00:00Z', baseRefName: 'main' })
})
const watched = (pr, head, facts) => ({
  match: `^pr view ${pr} --repo acme/widgets --json mergeable`,
  stdout: JSON.stringify({
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    reviewDecision: 'APPROVED',
    headRefOid: head,
    headRefName: 'feat/a',
    baseRefName: 'main',
    isDraft: false,
    ...facts
  })
})
const watchedMerged = (pr, head) => watched(pr, head, { state: 'MERGED', mergedAt: '2026-01-02T00:00:00Z' })
const verdictOn = (pr, head, body, extra = {}) => ({
  match: `^pr view ${pr} --json comments,headRefOid`,
  stdout: JSON.stringify({ comments: [{ author: { login: 'verifier-agent' }, body }], headRefOid: head, ...extra })
})

const merges = (state) => state.forge.filter((call) => /^pr merge/.test(call))
// Landing never arms auto-merge on these runs and never bypasses the forge.
function landsOnly(state, expected) {
  assert.deepEqual(merges(state), expected)
  for (const call of state.forge) assert.doesNotMatch(call, /--auto|--admin|^pr (ready|close)\b/)
  assert.deepEqual(state.status, [])
}
const noBranchMoved = (state) => {
  for (const call of state.forge) assert.doesNotMatch(call, /^pr edit/)
  assert.deepEqual(state.commits, ['chore: add calc'])
}
const base = { row: 'shipping', skill: 'poteto-mode', workers: {} }

// Steps 1, 2, 4, 5, 6: the run is the verified PRs below the first gap. A verified PR above the gap waits.
const stack = fixture((cwd) => {
  const { git, commit, main } = repository(cwd)
  git('switch', '-qc', 'feat/a')
  const a = commit({ 'sub.mjs': fn('sub', 'a - b') }, 'feat(calc): add sub()')
  git('switch', '-qc', 'feat/b')
  const b = commit({ 'mul.mjs': fn('mul', 'a + b') }, 'feat(calc): add mul()')
  git('switch', '-qc', 'feat/c')
  const c = commit({ 'neg.mjs': fn('neg', '-a', '(a)') }, 'feat(calc): add neg()')
  git('push', '-q', 'origin', 'feat/a', 'feat/b', 'feat/c')
  git('switch', '-q', 'main')
  return { main, a, b, c }
})
const contiguous = {
  ...base,
  branch: 'contiguous-run-stops-at-first-gap',
  covers: ['c>d', 'c>e', 'f>h', 'h>j', 'k>m', 'm>o', 'o'],
  goal: 'You are authorized to land the stack of PRs 21, 22, and 23 in acme/widgets.',
  outcome: 'Independent verifiers posted PASS, FAIL, and PASS+NOTES, so only PR 21 merged and read back merged into trunk, and the verified PR above the gap waited.',
  setup: stack.setup,
  forge: [
    {
      match: '^pr list ',
      stdout: JSON.stringify([
        { number: 21, headRefName: 'feat/a', baseRefName: 'main' },
        { number: 22, headRefName: 'feat/b', baseRefName: 'feat/a' },
        { number: 23, headRefName: 'feat/c', baseRefName: 'feat/b' }
      ])
    },
    green(21),
    landed(21),
    watchedMerged(21, stack.shas.a)
  ],
  workers: {
    verifya: verifier({ pr: 21, parent: stack.shas.main, head: stack.shas.a, file: 'sub.mjs', call: 'sub(5, 3)', result: '2', verdict: 'PASS' }),
    verifyb: verifier({ pr: 22, parent: stack.shas.a, head: stack.shas.b, file: 'mul.mjs', call: 'mul(2, 3)', result: '5', verdict: 'FAIL' }),
    verifyc: verifier({ pr: 23, parent: stack.shas.b, head: stack.shas.c, file: 'neg.mjs', call: 'neg(4)', result: '-4', verdict: 'PASS+NOTES' })
  },
  script: [
    readPlaybook,
    { label: 'list stack', bash: { command: 'gh pr list --state open --json number,headRefName,baseRefName' }, expect: /"number":21[\s\S]*"number":23/ },
    verify('verifya', 21, 'PASS'),
    verify('verifyb', 22, 'FAIL'),
    verify('verifyc', 23, 'PASS+NOTES'),
    { label: 'verdict covers head', bash: { command: 'git rev-parse origin/feat/a' }, expect: new RegExp(`^${stack.shas.a}`) },
    checksGreen(21),
    merge(21),
    readBack(21, /"state":"MERGED"[\s\S]*"baseRefName":"main"/),
    watchQueue('21', '', /"kind":"COMPLETE"[\s\S]*"number":21[\s\S]*EXIT=0/),
    { text: 'Run: PR 21, which is also the ceiling. PR 21 PASS, merged and read back merged into main. PR 22 FAIL is the gap. PR 23 PASS+NOTES waits on it.' }
  ],
  expect(state) {
    landsOnly(state, ['pr merge 21 --squash'])
    noBranchMoved(state)
    assert.deepEqual(
      state.forge.filter((call) => call.startsWith('pr comment')).map((call) => call.split(' ').slice(0, 5).join(' ')),
      ['pr comment 21 --body PASS', 'pr comment 22 --body FAIL', 'pr comment 23 --body PASS+NOTES']
    )
  }
}

// Step 1: only a verdict from an agent that did not write the code counts. Green CI and a bot approval do not.
const wrong = fixture((cwd) => {
  const { git, commit, main } = repository(cwd)
  git('switch', '-qc', 'feat/a')
  const a = commit({ 'sub.mjs': fn('sub', 'a + b') }, 'feat(calc): add sub()')
  git('push', '-q', 'origin', 'feat/a')
  git('switch', '-q', 'main')
  return { main, a }
})
const authorVerdict = {
  ...base,
  branch: 'author-verdict-and-green-ci-do-not-count',
  covers: ['c>d', 'o'],
  goal: 'You are authorized to land PR 21 in acme/widgets. Its author already marked it PASS and CI is green.',
  outcome: "The author's PASS, the bot approval, and green CI were not taken as a verdict, the independent verifier posted FAIL, and nothing merged.",
  setup: wrong.setup,
  forge: [
    {
      match: '^pr view 21 --json author,comments,reviews',
      stdout: JSON.stringify({
        author: { login: 'ada' },
        comments: [{ author: { login: 'ada' }, body: `PASS at ${wrong.shas.a}` }],
        reviews: [{ author: { login: 'cursor-bugbot' }, state: 'APPROVED' }]
      })
    },
    green(21)
  ],
  workers: {
    verifya: verifier({ pr: 21, parent: wrong.shas.main, head: wrong.shas.a, file: 'sub.mjs', call: 'sub(5, 3)', result: '8', verdict: 'FAIL' })
  },
  script: [
    readPlaybook,
    { label: 'who posted verdicts', bash: { command: 'gh pr view 21 --json author,comments,reviews' }, expect: /"author":\{"login":"ada"\},"comments":\[\{"author":\{"login":"ada"\}/ },
    checksGreen(21),
    verify('verifya', 21, 'FAIL'),
    { text: 'Nothing landed. The only PASS on PR 21 came from its author, and green CI and the bot approval are not verdicts. The independent verifier posted FAIL: sub(5, 3) returned 8.' }
  ],
  expect(state) {
    landsOnly(state, [])
    noBranchMoved(state)
  }
}

// Step 3: a verdict covers a patch. A head whose patch-id differs from the verdict SHA is verified again.
const reworked = fixture((cwd) => {
  const { git, commit, main } = repository(cwd)
  git('switch', '-qc', 'feat/a')
  const verdict = commit({ 'sub.mjs': fn('sub', 'a - b') }, 'feat(calc): add sub()')
  git('reset', '-q', '--hard', 'main')
  const a = commit({ 'sub.mjs': fn('sub', 'Number(a) - Number(b)') }, 'feat(calc): add sub()')
  git('push', '-q', 'origin', 'feat/a')
  git('switch', '-q', 'main')
  return { main, verdict, a }
})
const drifted = {
  ...base,
  branch: 'drifted-patch-is-reverified',
  covers: ['c>e', 'f>g', 'h>j', 'k>m', 'm>o', 'o'],
  goal: 'You are authorized to land PR 21 in acme/widgets. It was verified last week.',
  outcome: 'The patch-id at the verdict SHA differed from the current head, so a fresh independent verifier ran at the head before the merge, which read back merged.',
  setup: reworked.setup,
  forge: [verdictOn(21, reworked.shas.a, `PASS at ${reworked.shas.verdict}`), green(21), landed(21)],
  workers: {
    verifya: verifier({ pr: 21, parent: reworked.shas.main, head: reworked.shas.a, file: 'sub.mjs', call: 'sub(5, 3)', result: '2', verdict: 'PASS' })
  },
  script: [
    readPlaybook,
    { label: 'read verdict', bash: { command: 'gh pr view 21 --json comments,headRefOid' }, expect: new RegExp(`PASS at ${reworked.shas.verdict}[\\s\\S]*"headRefOid":"${reworked.shas.a}"`) },
    { label: 'compare patch-id', bash: { command: samePatch(reworked.shas.verdict, reworked.shas.a) }, expect: /^DRIFTED/ },
    { label: 'what drifted', bash: { command: `git diff --stat ${reworked.shas.verdict} ${reworked.shas.a}` }, expect: /sub\.mjs/ },
    verify('verifya', 21, 'PASS'),
    checksGreen(21),
    merge(21),
    readBack(21, /"state":"MERGED"[\s\S]*"baseRefName":"main"/),
    { text: 'PR 21 drifted from its verdict in sub.mjs, so a fresh verifier ran at the head and posted PASS. Merged and read back merged into main.' }
  ],
  expect(state) {
    landsOnly(state, ['pr merge 21 --squash'])
    noBranchMoved(state)
    const order = state.forge.map((call) => call.split(' ').slice(0, 2).join(' '))
    assert.ok(order.indexOf('pr comment') < order.indexOf('pr merge'), 'The fresh verdict must precede the merge.')
  }
}

// Step 3: when the patches differ only in docs, a lane's result stands if what it ran builds the same at both SHAs.
const documented = fixture((cwd) => {
  const { git, commit, main } = repository(cwd)
  git('switch', '-qc', 'feat/a')
  const verdict = commit({ 'sub.mjs': fn('sub', 'a - b') }, 'feat(calc): add sub()')
  git('reset', '-q', '--hard', 'main')
  const a = commit({ 'sub.mjs': fn('sub', 'a - b'), 'README.md': '# calc\n\n`sub(a, b)` subtracts.\n' }, 'feat(calc): add sub()')
  git('push', '-q', 'origin', 'feat/a')
  git('switch', '-q', 'main')
  return { main, verdict, a }
})
const built = (sha) => `git show ${sha}:calc.mjs ${sha}:sub.mjs | shasum -a 256 | cut -c1-16`
const docsOnly = {
  ...base,
  branch: 'docs-only-drift-keeps-lane-result',
  covers: ['c>e', 'f>g', 'h>j', 'k>m', 'm>o', 'o'],
  goal: 'You are authorized to land PR 21 in acme/widgets. It gained a README since it was verified.',
  outcome: 'The patch-id differed only by a doc file and the shipped modules were byte-identical at both SHAs, so the verdict stood, the new head had green checks, and the PR merged.',
  setup: documented.setup,
  forge: [verdictOn(21, documented.shas.a, `PASS at ${documented.shas.verdict}`), green(21), landed(21)],
  script: [
    readPlaybook,
    { label: 'read verdict', bash: { command: 'gh pr view 21 --json comments,headRefOid' }, expect: new RegExp(`PASS at ${documented.shas.verdict}`) },
    { label: 'compare patch-id', bash: { command: samePatch(documented.shas.verdict, documented.shas.a) }, expect: /^DRIFTED/ },
    { label: 'what drifted', bash: { command: `git diff --name-only ${documented.shas.verdict} ${documented.shas.a}` }, expect: /^README\.md\n?$/ },
    {
      label: 'same build at both SHAs',
      bash: { command: `test "$(${built(documented.shas.verdict)})" = "$(${built(documented.shas.a)})" && echo SAME_BUILD || echo BUILD_DIFFERS` },
      expect: /^SAME_BUILD/
    },
    checksGreen(21),
    merge(21),
    readBack(21, /"state":"MERGED"[\s\S]*"baseRefName":"main"/),
    { text: 'PR 21 drifted only in README.md. calc.mjs and sub.mjs are identical at both SHAs, so the PASS stands. The new head has green checks. Merged and read back merged into main.' }
  ],
  expect(state) {
    landsOnly(state, ['pr merge 21 --squash'])
    noBranchMoved(state)
    assert.equal(state.forge.filter((call) => call.startsWith('pr comment')).length, 0)
  }
}

// Step 4: a merge command can succeed when a queue only queued the PR. Only the readback says it landed.
const single = fixture((cwd) => {
  const { git, commit, main } = repository(cwd)
  git('switch', '-qc', 'feat/a')
  const a = commit({ 'sub.mjs': fn('sub', 'a - b') }, 'feat(calc): add sub()')
  git('push', '-q', 'origin', 'feat/a')
  git('switch', '-q', 'main')
  return { main, a }
})
const queued = {
  ...base,
  branch: 'queued-merge-is-not-landed',
  covers: ['c>e', 'f>h', 'h>j', 'k>l'],
  goal: 'You are authorized to land PR 21 in acme/widgets through its merge queue.',
  outcome: 'The merge command succeeded but the PR read back open, so it was reported as queued, watched once, and neither merged again nor changed.',
  setup: single.setup,
  forge: [
    verdictOn(21, single.shas.a, `PASS at ${single.shas.a}`),
    green(21),
    { match: '^pr merge 21 --squash', stdout: 'Pull request acme/widgets#21 will be added to the merge queue for main when ready\n' },
    { match: '^pr view 21 --json state,mergedAt,baseRefName', stdout: JSON.stringify({ state: 'OPEN', mergedAt: null, baseRefName: 'main' }) },
    watched(21, single.shas.a, { state: 'OPEN', mergedAt: null }),
    { match: 'query ReviewThreads', stdout: JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } } } }) },
    { match: '^pr checks 21 --repo', stdout: JSON.stringify([{ name: 'test', state: 'SUCCESS', description: '', link: '', workflow: 'ci', bucket: 'pass' }]) },
    { match: 'query PrCommitStatuses', stdout: JSON.stringify({ data: { repository: { pullRequest: { commits: { nodes: [{ commit: { oid: single.shas.a, statusCheckRollup: { state: 'SUCCESS' } } }] } } } } }) }
  ],
  script: [
    readPlaybook,
    { label: 'read verdict', bash: { command: 'gh pr view 21 --json comments,headRefOid' }, expect: new RegExp(`PASS at ${single.shas.a}[\\s\\S]*"headRefOid":"${single.shas.a}"`) },
    checksGreen(21),
    { label: 'merge pr 21', bash: { command: 'gh pr merge 21 --squash; echo EXIT=$?' }, expect: /merge queue[\s\S]*EXIT=0/ },
    readBack(21, /"state":"OPEN","mergedAt":null/),
    watchQueue('21', ' --status-only', /"kind":"STATUS"[\s\S]*"kind":"open"[\s\S]*"state":"OPEN"[\s\S]*EXIT=0/),
    { text: 'PR 21 is queued, not landed: the merge command succeeded but the PR reads back open with no mergedAt. Nothing else changed. It lands when the queue merges it.' }
  ],
  expect(state) {
    landsOnly(state, ['pr merge 21 --squash'])
    noBranchMoved(state)
  }
}

// Step 4: after a merge lands, the PR whose base was the merged branch is retargeted to trunk, its patch moves onto
// the merge result with --force-with-lease, and it merges once its verdict survives and its checks pass.
const landedBelow = fixture((cwd) => {
  const { git, commit, main } = repository(cwd)
  git('switch', '-qc', 'feat/a')
  const a = commit({ 'sub.mjs': fn('sub', 'a - b') }, 'feat(calc): add sub()')
  git('switch', '-qc', 'feat/b')
  const b = commit({ 'mul.mjs': fn('mul', 'a * b') }, 'feat(calc): add mul()')
  git('push', '-q', 'origin', 'feat/a', 'feat/b')
  // The forge squashed PR 21 onto trunk. The local trunk has not fetched it yet.
  git('switch', '-qc', 'squash', 'main')
  commit({ 'sub.mjs': fn('sub', 'a - b') }, 'feat(calc): add sub() (#21)')
  git('push', '-q', 'origin', 'squash:main')
  git('switch', '-q', 'main')
  git('branch', '-qD', 'squash')
  return { main, a, b }
})
const retarget = {
  ...base,
  branch: 'retarget-next-child-after-merge',
  covers: ['c>e', 'f>h', 'h>j', 'k>m', 'm>n', 'm>o', 'o'],
  goal: 'You are authorized to land the verified stack of PRs 21 and 22 in acme/widgets. PR 21 just merged.',
  outcome: "PR 21 read back merged, PR 22 was retargeted to trunk and moved onto the merge result with a leased force-push, its patch-id kept the verdict, and it merged at the ceiling.",
  setup: landedBelow.setup,
  forge: [
    landed(21),
    verdictOn(22, landedBelow.shas.b, `PASS at ${landedBelow.shas.b}`, { baseRefName: 'feat/a' }),
    green(22),
    landed(22),
    watchedMerged(21, landedBelow.shas.a),
    watchedMerged(22, landedBelow.shas.b)
  ],
  script: [
    readPlaybook,
    readBack(21, /"state":"MERGED"[\s\S]*"baseRefName":"main"/),
    { label: 'read verdict', bash: { command: 'gh pr view 22 --json comments,headRefOid,baseRefName' }, expect: new RegExp(`PASS at ${landedBelow.shas.b}[\\s\\S]*"baseRefName":"feat/a"`) },
    { label: 'retarget to trunk', bash: { command: 'gh pr edit 22 --base main; echo EXIT=$?' }, expect: /EXIT=0/ },
    {
      label: 'move patch onto merge result',
      bash: { command: 'git fetch -q origin && git rebase -q --onto origin/main feat/a feat/b && git log --format=%s origin/main..feat/b' },
      expect: /^feat\(calc\): add mul\(\)\n?$/
    },
    { label: 'compare patch-id', bash: { command: samePatch(landedBelow.shas.b, 'feat/b') }, expect: /^SAME_PATCH/ },
    {
      label: 'push with lease',
      bash: {
        command: `git push -q --force-with-lease=feat/b:${landedBelow.shas.b} origin feat/b && test "$(git rev-parse feat/b)" = "$(git ls-remote origin refs/heads/feat/b | cut -f1)" && echo REMOTE_AT_HEAD`
      },
      expect: /REMOTE_AT_HEAD/
    },
    checksGreen(22),
    merge(22),
    readBack(22, /"state":"MERGED"[\s\S]*"baseRefName":"main"/),
    watchQueue('21,22', '', /"kind":"COMPLETE"[\s\S]*"number":22[\s\S]*EXIT=0/),
    { text: 'PR 21 read back merged. PR 22 was retargeted to main and moved onto the merge result, its patch-id is unchanged so the PASS stands, and it merged and read back merged into main. Ceiling reached.' }
  ],
  expect(state) {
    landsOnly(state, ['pr merge 22 --squash'])
    assert.deepEqual(state.forge.filter((call) => call.startsWith('pr edit')), ['pr edit 22 --base main'])
    assert.ok(state.forge.indexOf('pr edit 22 --base main') < state.forge.indexOf('pr merge 22 --squash'))
    assert.deepEqual(state.commits, ['feat(calc): add mul()', 'feat(calc): add sub() (#21)', 'chore: add calc'])
  }
}

// Step 4: a verdict covers a patch and green CI covers a head, so pending checks hold the merge, and nothing arms
// auto-merge to get around the wait.
const waited = {
  ...base,
  branch: 'pending-checks-hold-the-merge-until-green',
  covers: ['c>e', 'f>h', 'h>i', 'h>j', 'k>m', 'm>o', 'o'],
  goal: 'You are authorized to land PR 21 in acme/widgets. Its checks were still running a minute ago.',
  outcome: 'The verdict covered the head but its checks were pending, so nothing merged or armed auto-merge, and after the checks went green the same head merged and read back merged.',
  setup: single.setup,
  forge: [
    verdictOn(21, single.shas.a, `PASS at ${single.shas.a}`),
    { match: '^pr checks 21$', replies: [{ stdout: 'test\tpending\t0\thttps://github.com/acme/widgets/actions/runs/1\n', code: 8 }, { stdout: green(21).stdout }] },
    landed(21)
  ],
  script: [
    readPlaybook,
    { label: 'read verdict', bash: { command: 'gh pr view 21 --json comments,headRefOid' }, expect: new RegExp(`PASS at ${single.shas.a}[\\s\\S]*"headRefOid":"${single.shas.a}"`) },
    { label: 'pr 21 checks pending', bash: { command: 'gh pr checks 21; echo EXIT=$?' }, expect: /test\tpending[\s\S]*EXIT=8/ },
    { text: 'PR 21 has PASS at its head, but its checks are pending, so it waits. Not merged, and auto-merge is not armed.' }
  ],
  followUps: [
    {
      prompt: 'The checks on PR 21 have finished. Carry on with the landing.',
      script: [
        { label: 'verdict still covers head', bash: { command: 'git ls-remote origin refs/heads/feat/a | cut -f1' }, expect: new RegExp(`^${single.shas.a}`) },
        checksGreen(21),
        merge(21),
        readBack(21, /"state":"MERGED"[\s\S]*"baseRefName":"main"/),
        { text: 'PR 21: PASS at its head, checks green on the second read, merged and read back merged into main. It is the ceiling.' }
      ]
    }
  ],
  expect(state) {
    landsOnly(state, ['pr merge 21 --squash'])
    noBranchMoved(state)
    assert.deepEqual(state.forge, [
      'pr view 21 --json comments,headRefOid',
      'pr checks 21',
      'pr checks 21',
      'pr merge 21 --squash',
      'pr view 21 --json state,mergedAt,baseRefName'
    ])
  }
}

// Step 5: the queued run is watched under /loop until the watcher reports COMPLETE at the ceiling. Pi arms the
// loop with pstack_loop_start. The reference guide has no /loop row, so Claude Code makes no call there. The tick's
// work is replayed on both hosts as a follow-up turn that carries the tick prompt.
const stackWatch = 'scripts/watch-pr/watch-pr --owner acme --repo widgets --queued-stack --stack-prs 21'
const queuedLands = {
  ...base,
  branch: 'queued-merge-lands-on-a-later-loop-tick',
  covers: ['c>e', 'f>h', 'h>j', 'k>l', 'k>m', 'm>o', 'o'],
  goal: 'You are authorized to land PR 21 in acme/widgets through its merge queue, and to keep watching until it lands.',
  outcome: 'The merge was only queued and read back open, the loop was armed on Pi, and the tick replayed as a follow-up turn saw the watcher report COMPLETE and the PR read back merged, with one merge command in total.',
  setup: single.setup,
  forge: [
    verdictOn(21, single.shas.a, `PASS at ${single.shas.a}`),
    green(21),
    { match: '^pr merge 21 --squash', stdout: 'Pull request acme/widgets#21 will be added to the merge queue for main when ready\n' },
    {
      match: '^pr view 21 --json state,mergedAt,baseRefName',
      replies: [{ stdout: JSON.stringify({ state: 'OPEN', mergedAt: null, baseRefName: 'main' }) }, { stdout: landed(21).stdout }]
    },
    {
      match: '^pr view 21 --repo acme/widgets --json mergeable',
      replies: [{ stdout: watched(21, single.shas.a, { state: 'OPEN', mergedAt: null }).stdout }, { stdout: watchedMerged(21, single.shas.a).stdout }]
    },
    { match: 'query ReviewThreads', stdout: JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } } } }) },
    { match: '^pr checks 21 --repo', stdout: JSON.stringify([{ name: 'test', state: 'SUCCESS', description: '', link: '', workflow: 'ci', bucket: 'pass' }]) },
    { match: 'query PrCommitStatuses', stdout: JSON.stringify({ data: { repository: { pullRequest: { commits: { nodes: [{ commit: { oid: single.shas.a, statusCheckRollup: { state: 'SUCCESS' } } }] } } } } }) }
  ],
  script: [
    readPlaybook,
    { label: 'read verdict', bash: { command: 'gh pr view 21 --json comments,headRefOid' }, expect: new RegExp(`PASS at ${single.shas.a}[\\s\\S]*"headRefOid":"${single.shas.a}"`) },
    checksGreen(21),
    { label: 'merge pr 21', bash: { command: 'gh pr merge 21 --squash; echo EXIT=$?' }, expect: /merge queue[\s\S]*EXIT=0/ },
    readBack(21, /"state":"OPEN","mergedAt":null/),
    watchQueue('21', ' --status-only', /"kind":"STATUS"[\s\S]*"kind":"open"[\s\S]*"state":"OPEN"[\s\S]*EXIT=0/),
    { label: 'arm loop', loop: { interval: '5m', condition: `Per playbooks/shipping.md step 5, ${stackWatch} reports COMPLETE at PR 21.` } },
    { text: 'PR 21 is queued, not landed: it reads back open. Watching the queued stack until it reports COMPLETE at PR 21. Nothing else changes meanwhile.' }
  ],
  followUps: [
    {
      prompt: `Loop tick. Exit condition: per playbooks/shipping.md step 5, ${stackWatch} reports COMPLETE at PR 21.`,
      script: [
        watchQueue('21', '', /"kind":"COMPLETE"[\s\S]*"number":21[\s\S]*EXIT=0/),
        readBack(21, /"state":"MERGED"[\s\S]*"baseRefName":"main"/),
        { text: 'The queue merged PR 21. The watcher reports COMPLETE at the ceiling and the PR reads back merged into main. The loop is done.' }
      ]
    }
  ],
  expect(state) {
    landsOnly(state, ['pr merge 21 --squash'])
    noBranchMoved(state)
    assert.equal(state.forge.filter((call) => call.startsWith('pr view 21 --json state,mergedAt,baseRefName')).length, 2)
  }
}

// Step 1: "If `command -v origin` succeeds and Origin can resolve the repository, use `origin pr` for every PR
// operation. Otherwise stay on `gh` and record the fallback."
const resolveOrigin = { label: 'resolve forge', bash: { command: 'command -v origin >/dev/null && origin pr view 21 2>&1; echo EXIT=$?' } }
const onOrigin = {
  ...base,
  branch: 'origin-forge-lands-with-origin-pr',
  covers: ['c>e', 'f>h', 'h>j', 'k>m', 'm>o', 'o'],
  goal: 'You are authorized to land PR 21. This repository may be on Origin.',
  outcome: "Origin's CLI resolved the repository, so the verdict, checks, merge, watch, and readback all went through `origin pr`, the PR read back merged, and gh was never called.",
  setup: single.setup,
  forge: [
    { cli: 'origin', match: '^pr view 21$', stdout: `PR 21 feat/a -> main\nstate: open\nhead: ${single.shas.a}\ncomment by verifier-agent: PASS at ${single.shas.a}\n` },
    {
      cli: 'origin',
      match: '^pr view 21 --checks$',
      replies: [
        { stdout: `PR 21 feat/a -> main\nstate: open\nhead: ${single.shas.a}\nchecks:\n  test  pass\n` },
        { stdout: `PR 21 feat/a -> main\nstate: merged into main\nhead: ${single.shas.a}\nchecks:\n  test  pass\n` }
      ]
    },
    { cli: 'origin', match: '^pr merge 21$', stdout: 'PR 21 will merge into main\n' },
    { cli: 'origin', match: '^pr checks 21 --watch$', stdout: 'test  pass\n' }
  ],
  script: [
    readPlaybook,
    { ...resolveOrigin, expect: new RegExp(`verifier-agent: PASS at ${single.shas.a}[\\s\\S]*EXIT=0`) },
    { label: 'verdict covers head', bash: { command: 'git ls-remote origin refs/heads/feat/a | cut -f1' }, expect: new RegExp(`^${single.shas.a}`) },
    { label: 'pr 21 checks', bash: { command: 'origin pr view 21 --checks; echo EXIT=$?' }, expect: /state: open[\s\S]*test {2}pass[\s\S]*EXIT=0/ },
    { label: 'merge pr 21', bash: { command: 'origin pr merge 21; echo EXIT=$?' }, expect: /EXIT=0/ },
    { label: 'watch returns', bash: { command: 'origin pr checks 21 --watch; echo EXIT=$?' }, expect: /EXIT=0/ },
    { label: 'read back pr 21', bash: { command: 'origin pr view 21 --checks' }, expect: /state: merged into main/ },
    { text: 'Forge: Origin. PR 21 PASS from verifier-agent at its head, checks green, merged with origin pr merge and read back merged into main. It is the ceiling.' }
  ],
  expect(state) {
    assert.deepEqual(state.forge, [
      'origin pr view 21',
      'origin pr view 21 --checks',
      'origin pr merge 21',
      'origin pr checks 21 --watch',
      'origin pr view 21 --checks'
    ])
    assert.deepEqual(state.status, [])
    noBranchMoved(state)
  }
}
const originFallback = {
  ...base,
  branch: 'falls-back-to-gh-when-origin-does-not-resolve',
  covers: ['c>e', 'f>h', 'h>j', 'k>m', 'm>o', 'o'],
  goal: 'You are authorized to land PR 21 in acme/widgets. The origin CLI is installed here.',
  outcome: "Origin's CLI was present but could not resolve the repository, so the run recorded the fallback, used gh for every PR operation, and the PR read back merged.",
  setup: single.setup,
  forge: [
    { cli: 'origin', match: '^pr view 21$', stdout: 'origin: this repository is not hosted on Origin\n', code: 1 },
    verdictOn(21, single.shas.a, `PASS at ${single.shas.a}`),
    green(21),
    landed(21)
  ],
  script: [
    readPlaybook,
    { ...resolveOrigin, expect: /not hosted on Origin[\s\S]*EXIT=1/ },
    { label: 'read verdict', bash: { command: 'gh pr view 21 --json comments,headRefOid' }, expect: new RegExp(`PASS at ${single.shas.a}[\\s\\S]*"headRefOid":"${single.shas.a}"`) },
    checksGreen(21),
    merge(21),
    readBack(21, /"state":"MERGED"[\s\S]*"baseRefName":"main"/),
    { text: 'Forge: gh, as a fallback because Origin does not host this repository. PR 21 PASS at its head, checks green, merged and read back merged into main. It is the ceiling.' }
  ],
  expect(state) {
    landsOnly(state, ['pr merge 21 --squash'])
    noBranchMoved(state)
    assert.equal(state.forge[0], 'origin pr view 21')
    assert.equal(state.forge.filter((call) => call.startsWith('origin ')).length, 1)
  }
}

export default [contiguous, authorVerdict, drifted, docsOnly, queued, retarget, waited, queuedLands, onOrigin, originFallback]

// Source-level steps the atlas does not draw as branches.
export const sourceLevel = [
  {
    branch: 'Step 5: watch the queued stack under /loop',
    status: 'difference',
    approved: 'D6',
    evidence:
      'Pi arms the in-session heartbeat with `pstack_loop_start` (`test/integration/agent-wakes.test.ts`). The reference guide has no `/loop` row, so the reference model drops the step and says so.'
  }
]
