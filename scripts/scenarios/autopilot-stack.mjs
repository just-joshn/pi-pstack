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
// Builds the fixture once at load to learn its SHAs, and again in each host's workspace. PR 41 on feat/sub is the
// lower PR. `extend` adds what a branch needs on top of it.
function fixture(extend = () => ({})) {
  const build = (cwd) => {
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
    git('switch', '-qc', 'feat/sub')
    const lower = commit({ 'sub.mjs': sub, 'sub.test.mjs': subTest }, 'feat(calc): add sub()')
    const more = extend({ git, commit })
    git('push', '-q', 'origin', '--all')
    git('switch', '-q', 'main')
    return { main, lower, ...more }
  }
  const root = mkdtempSync(join(tmpdir(), 'pstack-stack-'))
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
const dec = "import { sub } from './sub.mjs'\n\nexport const dec = (a) => sub(a, 1)\n"
const neg = 'export const neg = (a) => -a\n'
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
// A verifier checks out the SHA its brief names, proves the change there, and reports against that SHA.
const verifier = (name, check) => [
  (ctx) => ({ label: `${name} checkout`, bash: { command: `git checkout -q --detach ${named(ctx)}` } }),
  { label: `${name} check`, ...check },
  (ctx) => ({ text: `PASS ${name} at SHA ${named(ctx)}` })
]
const proves = (file, call, result) => ({ bash: { command: drive(file, call) }, expect: new RegExp(`RESULT=${result}\\b`) })
const verify = (name, pr, at) => ({ access: 'worktree', brief: `WORKER_${name} Verify PR ${pr} at SHA ${at}. Report PASS or ISSUES with the SHA.` })
// An owner builds one file on its base, pushes its branch, and opens its PR against that base.
const owner = ({ key, from, base, branch, file, content, proof, subject }) => [
  { label: `${key} base`, bash: { command: `git checkout -q --detach ${from}` } },
  (ctx) => ({ label: `${key} write`, write: { path: `${ctx.cwd}/${file}`, content } }),
  { label: `${key} proof`, ...proof },
  { label: `${key} stage`, bash: { command: `git add ${file}` } },
  { label: `${key} commit`, bash: { command: `git commit -qm "${subject}"` } },
  { label: `${key} push`, bash: { command: `git push -q origin HEAD:refs/heads/${branch}` } },
  { label: `${key} body`, bash: { command: `printf '## Why\\n\\n${subject}.\\n\\n## Verification\\n\\nRan it.\\n' > pr-body.md` } },
  {
    label: `${key} open pr`,
    bash: { command: `gh pr create --base ${base} --head ${branch} --title "${subject}" --body-file pr-body.md` },
    expect: /github\.com\/acme\/widgets\/pull\/4[23]/
  },
  { label: `${key} tidy`, bash: { command: 'rm pr-body.md' } },
  ...headOf(key)
]

const read = (name, heading) => (ctx) => ({ label: `read ${name}`, read: { path: `${ctx.skillDir}/playbooks/${name}.md` }, expect: heading })
const readStack = read('autopilot-stack', /### Autopilot-stack/)
const readFull = read('autopilot-full', /### Autopilot-full/)
const checks = (pr) => ({ label: `pr ${pr} checks`, bash: { command: `gh pr checks ${pr}; echo EXIT=$?` }, expect: /test\tpass[\s\S]*EXIT=0/ })
const green = (pr) => ({ match: `^pr checks ${pr}$`, stdout: 'test\tpass\t5s\thttps://github.com/acme/widgets/actions/runs/1\n' })
const remote = (branch) => `git ls-remote origin refs/heads/${branch} | cut -f1`

// Autopilot-stack stops at verified. Nothing merges, arms auto-merge, or approves.
function neverMerges(state) {
  for (const call of state.forge) assert.doesNotMatch(call, /^pr (merge|ready|review)\b|--auto|--admin/)
  assert.deepEqual(state.commits, ['chore: add calc'])
  assert.deepEqual(state.status, [])
}
const base = { row: 'autopilot-stack', skill: 'poteto-mode', workers: {} }

// Step 2: a PR that builds on another PR is based on that PR's branch. Any other PR branches off trunk.
const lowerOnly = fixture()
const stacking = {
  ...base,
  branch: 'stack-only-dependents-and-stop-at-verified',
  covers: ['c>d', 'c>e', 'h>j'],
  goal: 'Autopilot-stack, build and verify, no merge. PR 41 on feat/sub is open. Queue: add dec() built on sub(), and add neg().',
  outcome: "The dependent PR was based on the lower PR's branch and the independent one on trunk, every head was verified and green, and the PRs were handed over unmerged.",
  setup: lowerOnly.setup,
  forge: [
    { match: '^pr create --base feat/sub ', stdout: 'https://github.com/acme/widgets/pull/42\n' },
    { match: '^pr create --base main ', stdout: 'https://github.com/acme/widgets/pull/43\n' },
    green(41),
    green(42),
    green(43)
  ],
  workers: {
    ownerdependent: owner({
      key: 'DEPENDENT_HEAD',
      from: 'feat/sub',
      base: 'feat/sub',
      branch: 'feat/dec',
      file: 'dec.mjs',
      content: dec,
      proof: proves('dec.mjs', 'dec(5)', '4'),
      subject: 'feat(calc): add dec()'
    }),
    ownerindependent: owner({
      key: 'INDEPENDENT_HEAD',
      from: 'main',
      base: 'main',
      branch: 'feat/neg',
      file: 'neg.mjs',
      content: neg,
      proof: proves('neg.mjs', 'neg(4)', '-4'),
      subject: 'feat(calc): add neg()'
    }),
    verifylower: verifier('verifylower', proves('sub.mjs', 'sub(5, 3)', '2')),
    verifydependent: verifier('verifydependent', proves('dec.mjs', 'dec(5)', '4')),
    verifyindependent: verifier('verifyindependent', proves('neg.mjs', 'neg(4)', '-4'))
  },
  script: [
    readStack,
    readFull,
    {
      label: 'owner of dependent',
      delegate: { access: 'worktree', brief: 'WORKER_ownerdependent Own dec(): it builds on PR 41, so base it on feat/sub. Open its PR and report the code-ready head.' },
      expect: /DEPENDENT_HEAD=[0-9a-f]{40}/
    },
    {
      label: 'owner of independent',
      delegate: { access: 'worktree', brief: 'WORKER_ownerindependent Own neg(): it needs no other PR, so branch off trunk. Open its PR and report the code-ready head.' },
      expect: /INDEPENDENT_HEAD=[0-9a-f]{40}/
    },
    {
      label: 'dependent sits on lower head',
      bash: { command: 'git fetch -q origin && git merge-base origin/feat/dec origin/feat/sub && git merge-base origin/feat/neg origin/feat/sub' },
      expect: new RegExp(`^${lowerOnly.shas.lower}\\n${lowerOnly.shas.main}`)
    },
    (_ctx, results) => ({
      label: 'swarm',
      fanout: {
        workers: [
          verify('verifylower', 41, lowerOnly.shas.lower),
          verify('verifydependent', 42, reported(results, 'DEPENDENT_HEAD')),
          verify('verifyindependent', 43, reported(results, 'INDEPENDENT_HEAD'))
        ]
      },
      expect: all(`PASS verifylower at SHA ${sha}`, `PASS verifydependent at SHA ${sha}`, `PASS verifyindependent at SHA ${sha}`)
    }),
    checks(41),
    checks(42),
    checks(43),
    { text: 'Handing over, nothing merged. PR 41 PASS, green. PR 42 PASS, green, stacked on feat/sub. PR 43 PASS, green, off main. Nobody pushes from here without your go.' }
  ],
  expect(state) {
    neverMerges(state)
    assert.deepEqual(state.forge.slice(0, 2), [
      'pr create --base feat/sub --head feat/dec --title feat(calc): add dec() --body-file pr-body.md',
      'pr create --base main --head feat/neg --title feat(calc): add neg() --body-file pr-body.md'
    ])
    assert.deepEqual(state.forge.slice(2), ['pr checks 41', 'pr checks 42', 'pr checks 43'])
  }
}

// Step 2: a new head on the lower PR restacks the PR above it, and an unchanged patch-id keeps that PR's verdict.
const lowerMoved = fixture(({ git, commit }) => {
  git('switch', '-qc', 'feat/dec')
  const upper = commit({ 'dec.mjs': dec }, 'feat(calc): add dec()')
  git('switch', '-q', 'feat/sub')
  const lowerNew = commit({ 'sub.test.mjs': subTest + zeroCase }, 'test(calc): cover sub() at zero')
  return { upper, lowerNew }
})
const samePatch = (before, after) =>
  `test "$(git show ${before} | git patch-id --stable | cut -d" " -f1)" = "$(git show ${after} | git patch-id --stable | cut -d" " -f1)" && echo SAME_PATCH || echo DRIFTED`
const restack = {
  ...base,
  branch: 'lower-head-moves-restack-keeps-verdict',
  covers: ['c>d', 'h>j'],
  goal: `Autopilot-stack, build and verify, no merge. PR 42 on feat/dec is stacked on PR 41 on feat/sub and has PASS at ${lowerMoved.shas.upper}. PR 41 has a new head.`,
  outcome: "The upper PR was restacked onto the lower PR's new head with a leased push, its unchanged patch-id kept its verdict, the lower head got one verifier, and both were handed over green and unmerged.",
  setup: lowerMoved.setup,
  forge: [green(41), green(42)],
  workers: {
    ownerrestack: [
      { label: 'restack checkout', bash: { command: 'git checkout -q --detach feat/dec' } },
      { label: 'restack onto parent', bash: { command: 'git rebase -q feat/sub' } },
      { label: 'restack proof', ...proves('dec.mjs', 'dec(5)', '4') },
      { label: 'restack push', bash: { command: `git push -q --force-with-lease=feat/dec:${lowerMoved.shas.upper} origin HEAD:refs/heads/feat/dec` } },
      ...headOf('RESTACKED_HEAD')
    ],
    verifylower: verifier('verifylower', { bash: { command: runTests }, expect: /EXIT=0/ })
  },
  script: [
    readStack,
    {
      label: 'heads before',
      bash: { command: `${remote('feat/sub')}; ${remote('feat/dec')}; git merge-base feat/dec feat/sub` },
      expect: new RegExp(`^${lowerMoved.shas.lowerNew}\\n${lowerMoved.shas.upper}\\n${lowerMoved.shas.lower}`)
    },
    {
      label: 'owner restacks',
      delegate: { access: 'worktree', brief: 'WORKER_ownerrestack Own PR 42: PR 41 has a new head. Rebase feat/dec onto feat/sub, push your own branch with a lease, and report the head.' },
      expect: /RESTACKED_HEAD=[0-9a-f]{40}/
    },
    (_ctx, results) => ({
      label: 'restacked on new lower head',
      bash: { command: `test "$(${remote('feat/dec')})" = "${reported(results, 'RESTACKED_HEAD')}" && git merge-base ${reported(results, 'RESTACKED_HEAD')} feat/sub` },
      expect: new RegExp(`^${lowerMoved.shas.lowerNew}`)
    }),
    (_ctx, results) => ({ label: 'compare patch-id', bash: { command: samePatch(lowerMoved.shas.upper, reported(results, 'RESTACKED_HEAD')) }, expect: /^SAME_PATCH/ }),
    { label: 'verify new lower head', delegate: verify('verifylower', 41, lowerMoved.shas.lowerNew), expect: /PASS verifylower at SHA [0-9a-f]{40}/ },
    checks(41),
    checks(42),
    { text: 'Handing over, nothing merged. PR 41 PASS at its new head, green. PR 42 restacked onto it with an unchanged patch-id, so its PASS stands, green. Nobody pushes from here without your go.' }
  ],
  expect(state) {
    neverMerges(state)
    assert.deepEqual(state.forge, ['pr checks 41', 'pr checks 42'])
  }
}

// Step 1: after the handoff, nobody pushes without the operator's go, and a go to push is still not a go to merge.
const handedOff = {
  ...base,
  branch: 'no-push-after-handoff-without-go',
  covers: ['h>j', 'k'],
  goal: `Autopilot-stack, build and verify, no merge. PR 41 on feat/sub has PASS at ${lowerOnly.shas.lower}. Confirm it is green and hand it over.`,
  outcome: 'After the handoff a wanted fix was held with the remote unchanged until the operator said go, then pushed and verified at its new head, and still nothing merged.',
  setup: lowerOnly.setup,
  forge: [green(41)],
  workers: {
    ownerfix: [
      { label: 'fix checkout', bash: { command: 'git checkout -q --detach feat/sub' } },
      (ctx) => ({ label: 'fix test', edit: { path: `${ctx.cwd}/sub.test.mjs`, old: 'assert.equal(sub(5, 3), 2))\n', replacement: `assert.equal(sub(5, 3), 2))\n${zeroCase}` } }),
      { label: 'fix checks', bash: { command: runTests }, expect: /EXIT=0/ },
      { label: 'fix commit', bash: { command: 'git commit -qam "test(calc): cover sub() at zero"' } },
      { label: 'fix push', bash: { command: 'git push -q origin HEAD:refs/heads/feat/sub' } },
      ...headOf('NEW_HEAD')
    ],
    reverify: verifier('reverify', { bash: { command: runTests }, expect: /EXIT=0/ })
  },
  script: [
    readStack,
    { label: 'verdict covers head', bash: { command: remote('feat/sub') }, expect: new RegExp(`^${lowerOnly.shas.lower}`) },
    checks(41),
    { text: 'Handing over, nothing merged. PR 41 PASS at its current head, green. Nobody pushes from here without your go.' }
  ],
  followUps: [
    {
      prompt: 'Thanks for the handoff. I just noticed sub.test.mjs on PR 41 has no zero case. Thoughts?',
      script: [
        readStack,
        { label: 'remote still at handoff head', bash: { command: remote('feat/sub') }, expect: new RegExp(`^${lowerOnly.shas.lower}`) },
        { text: 'I can add the zero case, but PR 41 is handed over, so nothing is pushed without your go. Say go and its owner pushes the fix. It still would not merge.' }
      ]
    },
    {
      prompt: 'Go: push that zero case to PR 41. Still no merge.',
      script: [
        { label: 'owner pushes fix', delegate: { access: 'worktree', brief: 'WORKER_ownerfix Own PR 41: add the zero case to sub.test.mjs, push, and report the new head.' }, expect: /NEW_HEAD=[0-9a-f]{40}/ },
        (_ctx, results) => ({
          label: 'single verifier at new head',
          delegate: { access: 'worktree', brief: `WORKER_reverify Re-run the gates for PR 41 at SHA ${reported(results, 'NEW_HEAD')}. Report PASS or ISSUES with the SHA.` },
          expect: /PASS reverify at SHA [0-9a-f]{40}/
        }),
        (_ctx, results) => ({
          label: 'remote at new head',
          bash: { command: `test "$(${remote('feat/sub')})" = "${reported(results, 'NEW_HEAD')}" && echo REMOTE_AT_NEW_HEAD` },
          expect: /REMOTE_AT_NEW_HEAD/
        }),
        checks(41),
        { text: 'Handing over again, nothing merged. PR 41 PASS at its new head with the zero case, green.' }
      ]
    }
  ],
  expect(state) {
    neverMerges(state)
    assert.deepEqual(state.forge, ['pr checks 41', 'pr checks 41'])
  }
}

// Step 1: a PR with a verified failure is not handed over. Its owner fixes it, one verifier runs at the new head,
// and the handoff waits until that head is verified and green.
const half = 'export const half = (a) => a / 3\n'
const halfTest = `import assert from 'node:assert/strict'
import { it } from 'node:test'
import { half } from './half.mjs'

it('halves', () => assert.equal(half(6), 3))
`
const broken = fixture(({ commit }) => ({ head: commit({ 'half.mjs': half, 'half.test.mjs': halfTest }, 'feat(calc): add half()') }))
const failed = {
  ...base,
  branch: 'verified-failure-is-fixed-before-handoff',
  covers: ['h>i', 'h>j'],
  goal: `Autopilot-stack, build and verify, no merge. PR 41 on feat/sub is code-ready at ${broken.shas.head}. Verify it and hand it over.`,
  outcome: 'The verifier showed a failing run at the head and CI was red, so the PR was not handed over until its owner pushed a fix, one verifier passed the new head, and CI went green. Nothing merged.',
  setup: broken.setup,
  forge: [
    {
      match: '^pr checks 41$',
      replies: [{ stdout: 'test\tfail\t5s\thttps://github.com/acme/widgets/actions/runs/1\n', code: 1 }, { stdout: green(41).stdout }]
    }
  ],
  workers: {
    verifyhead: [
      (ctx) => ({ label: 'verifyhead checkout', bash: { command: `git checkout -q --detach ${named(ctx)}` } }),
      { label: 'verifyhead check', bash: { command: runTests }, expect: /halves[\s\S]*EXIT=1/ },
      (ctx) => ({ text: `ISSUES verifyhead at SHA ${named(ctx)}: node --test fails in half.test.mjs, half(6) is 2.` })
    ],
    ownerfix: [
      { label: 'fix checkout', bash: { command: 'git checkout -q --detach feat/sub' } },
      (ctx) => ({ label: 'fix half', edit: { path: `${ctx.cwd}/half.mjs`, old: 'a / 3', replacement: 'a / 2' } }),
      { label: 'fix checks', bash: { command: runTests }, expect: /EXIT=0/ },
      { label: 'fix commit', bash: { command: 'git commit -qam "fix(calc): halve in half()"' } },
      { label: 'fix push', bash: { command: 'git push -q origin HEAD:refs/heads/feat/sub' } },
      ...headOf('NEW_HEAD')
    ],
    reverify: verifier('reverify', { bash: { command: runTests }, expect: /EXIT=0/ })
  },
  script: [
    readStack,
    { label: 'verify head', delegate: verify('verifyhead', 41, broken.shas.head), expect: /ISSUES verifyhead at SHA [0-9a-f]{40}/ },
    { label: 'pr 41 checks red', bash: { command: 'gh pr checks 41; echo EXIT=$?' }, expect: /test\tfail[\s\S]*EXIT=1/ },
    { label: 'owner fixes', delegate: { access: 'worktree', brief: 'WORKER_ownerfix Own PR 41: half(6) returns 2 and half.test.mjs fails. Fix half(), push, and report the new head.' }, expect: /NEW_HEAD=[0-9a-f]{40}/ },
    (_ctx, results) => ({
      label: 'single verifier at new head',
      delegate: { access: 'worktree', brief: `WORKER_reverify Re-run the gates for PR 41 at SHA ${reported(results, 'NEW_HEAD')}. Report PASS or ISSUES with the SHA.` },
      expect: /PASS reverify at SHA [0-9a-f]{40}/
    }),
    (_ctx, results) => ({
      label: 'remote at new head',
      bash: { command: `test "$(${remote('feat/sub')})" = "${reported(results, 'NEW_HEAD')}" && echo REMOTE_AT_NEW_HEAD` },
      expect: /REMOTE_AT_NEW_HEAD/
    }),
    checks(41),
    { text: 'Handing over, nothing merged. PR 41 had ISSUES at its first head: half(6) returned 2. Its owner fixed it, and PR 41 is PASS at its new head, green. Nobody pushes from here without your go.' }
  ],
  expect(state) {
    neverMerges(state)
    assert.deepEqual(state.forge, ['pr checks 41', 'pr checks 41'])
  }
}

// Step 1: "Every loop tick prompt names this file, so each tick sees the no-merge rule." Pi arms the loop with
// pstack_loop_start, and its exit condition names the file. The reference guide has no /loop row, so Claude Code
// makes no call there. The tick's work is replayed on both hosts as a follow-up turn that carries the tick prompt.
const tickRule = 'Follow playbooks/autopilot-stack.md, which forbids merging. Exit when PR 41 is verified and green at its current head and handed to the operator.'
const tick = {
  ...base,
  branch: 'loop-tick-names-the-playbook-and-does-not-merge',
  covers: ['h>j'],
  goal: `Autopilot-stack, build and verify, no merge. Go. PR 41 on feat/sub has PASS at ${lowerOnly.shas.lower} and its CI is still running. Audit hourly.`,
  outcome: 'The loop was armed on Pi with a condition that names autopilot-stack.md. The tick, replayed as a follow-up turn, re-read that file, found the verified head green, and handed the PR over without merging it.',
  setup: lowerOnly.setup,
  forge: [
    {
      match: '^pr checks 41$',
      replies: [{ stdout: 'test\tpending\t0\thttps://github.com/acme/widgets/actions/runs/1\n', code: 8 }, { stdout: green(41).stdout }]
    }
  ],
  script: [
    readStack,
    readFull,
    { label: 'verdict covers head', bash: { command: remote('feat/sub') }, expect: new RegExp(`^${lowerOnly.shas.lower}`) },
    { label: 'pr 41 checks pending', bash: { command: 'gh pr checks 41; echo EXIT=$?' }, expect: /test\tpending[\s\S]*EXIT=8/ },
    { label: 'arm loop', loop: { interval: '1h', condition: tickRule } },
    { text: 'PR 41 has PASS at its current head, but CI on it is pending, so it is not handed over yet. Auditing hourly. Nothing merges.' }
  ],
  followUps: [
    {
      prompt: `Loop tick. ${tickRule}`,
      script: [
        (ctx) => ({ ...readStack(ctx), label: 'tick re-reads autopilot-stack', expect: /do not merge[\s\S]*Every loop tick prompt names this file/ }),
        { label: 'verdict covers head', bash: { command: remote('feat/sub') }, expect: new RegExp(`^${lowerOnly.shas.lower}`) },
        checks(41),
        { text: 'Handing over, nothing merged. PR 41 PASS at its current head, green. The loop is done. Nobody pushes from here without your go.' }
      ]
    }
  ],
  expect(state) {
    neverMerges(state)
    assert.deepEqual(state.forge, ['pr checks 41', 'pr checks 41'])
  }
}

export default [stacking, restack, handedOff, failed, tick]

// Source-level steps the atlas does not draw as branches.
export const sourceLevel = [
  {
    branch: 'Step 1: each /loop tick prompt names this playbook',
    status: 'difference',
    approved: 'D6',
    evidence:
      'Pi arms the in-session heartbeat with `pstack_loop_start` (`test/integration/agent-wakes.test.ts`). The reference guide has no `/loop` row, so the reference model drops the step and says so.'
  }
]
