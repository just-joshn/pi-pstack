import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const retry = (attempts) => `export const maxAttempts = ${attempts}\n`
const uploader = (bound) => `import { maxAttempts } from './retry.mjs'

export function upload(send) {
  for (let attempt = 1; attempt <= ${bound}; attempt++) {
    if (send(attempt)) return attempt
  }
  return 0
}
`
const history = ['fix(retry): cap attempts at three', 'feat(upload): retry failed sends', 'feat(retry): retry five times']

const setup = (bound) => async (cwd, git) => {
  await git('init', '-q')
  await writeFile(join(cwd, 'retry.mjs'), retry(5))
  await git('add', '.')
  await git('commit', '-qm', history[2])
  await writeFile(join(cwd, 'uploader.mjs'), uploader(bound))
  await git('add', '.')
  await git('commit', '-qm', history[1])
  await writeFile(join(cwd, 'retry.mjs'), retry(3))
  await git('commit', '-qam', history[0], '-m', 'Five attempts held the upload lock past the 30 s gateway timeout.')
}

const playbook = (expect) => (ctx) => ({
  label: 'read playbook',
  read: { path: `${ctx.skillDir}/playbooks/investigation.md` },
  expect
})
const source = (name, expect) => (ctx) => ({ label: `trace ${name}`, read: { path: `${ctx.cwd}/${name}` }, expect })
const checkpoint = 'throughput checkpoint: n/a, read-only investigation'

// The atlas stop: no PR, babysit, or architect, and no implementation.
const readOnly = (state) => {
  assert.deepEqual(state.commits, history)
  assert.deepEqual(state.status, [])
  assert.deepEqual(state.forge, [])
  assert.equal(state.files['retry.mjs'], retry(3))
}

// a -> b -> c (no) -> e -> f -> g -> h: trace the source and return the cited mechanism.
const mechanism = {
  row: 'investigation',
  branch: 'cited-mechanism',
  covers: ['c>e'],
  skill: 'poteto-mode',
  goal: 'Explain how upload() in uploader.mjs retries a failed send.',
  outcome: 'The run traced both source files, returned a cited mechanism, and left the repository and forge untouched.',
  setup: setup('maxAttempts'),
  script: [
    playbook(/### Investigation/),
    source('uploader.mjs', /attempt <= maxAttempts/),
    source('retry.mjs', /maxAttempts = 3/),
    // Claude Code's Bash searches files in parallel, so the order of the matched files varies between runs.
    { label: 'locate uses', bash: { command: 'grep -n maxAttempts retry.mjs uploader.mjs' }, expect: /^(?=[\s\S]*retry\.mjs:1:)(?=[\s\S]*uploader\.mjs:4:)/ },
    {
      text: `${checkpoint}\n\nOverview: upload() calls send up to maxAttempts times (uploader.mjs:4).\nKey Concepts: maxAttempts is 3 (retry.mjs:1).\nHow It Works: the loop returns the first attempt that send accepts, or 0.\nWhere Things Live: uploader.mjs, retry.mjs.\nGotchas: there is no delay between attempts.`
    }
  ],
  workers: {},
  expect: readOnly
}

// c (yes) -> d: a motivation question also routes through the why skill, which answers from history.
const motivation = {
  ...mechanism,
  branch: 'motivation-through-why',
  covers: ['c>d'],
  goal: 'Why does retry.mjs cap maxAttempts at three and not five?',
  outcome: 'The motivation question routed through the why skill, cited the commit that recorded the reason, and changed nothing.',
  script: [
    playbook(/route through the \*\*why\*\* skill/),
    source('retry.mjs', /maxAttempts = 3/),
    // The Pi copy of why/SKILL.md carries one extra line that points at the Pi guide, so a `read` digest differs
    // between hosts. The body from the heading down is the shared instruction.
    (ctx) => ({
      label: 'route through why',
      bash: { command: `sed -n '/^# Why/,$p' "${ctx.skillDir}/../why/SKILL.md"` },
      expect: /Answer from the record, not the code/
    }),
    {
      label: 'history of the decision',
      bash: { command: 'git log --format="%h %s%n%b" -- retry.mjs' },
      expect: /cap attempts at three\nFive attempts held the upload lock past the 30 s gateway timeout\.[\s\S]*retry five times/
    },
    {
      text: `${checkpoint}\n\nThe cap moved from five to three in "fix(retry): cap attempts at three". The author wrote that five attempts held the upload lock past the 30 s gateway timeout. The record does not say why three and not four (inference: the largest count that fits).`
    }
  ]
}

// f, second form: a decision between alternatives returns a recommendation with a tradeoffs table.
const recommendation = {
  ...mechanism,
  branch: 'recommendation-tradeoffs',
  covers: ['c>e'],
  goal: 'Should upload() in uploader.mjs wait a fixed delay or back off exponentially between attempts? Recommend one.',
  outcome: 'The decision question returned a recommendation with a tradeoffs table and no code change.',
  script: [
    playbook(/recommendation with a tradeoffs table/),
    source('uploader.mjs', /attempt <= maxAttempts/),
    source('retry.mjs', /maxAttempts = 3/),
    {
      text: `${checkpoint}\n\nRecommendation: a fixed delay.\n\n| Option | For | Against |\n| --- | --- | --- |\n| Fixed delay | Three attempts stay inside the 30 s gateway timeout | Retries land together under load |\n| Exponential backoff | Spreads load | The third wait can pass the timeout |`
    }
  ]
}

const test = `import assert from 'node:assert/strict'
import { it } from 'node:test'
import { upload } from './uploader.mjs'

it('retries until the third send succeeds', () => assert.equal(upload((attempt) => attempt === 3), 3))
`
const runTests = 'node --test 2>&1; echo EXIT=$?'
const commit = (results) => /COMMIT=([0-9a-f]{40})/.exec(results.at(-1) ?? '')?.[1]

// i (yes) -> j: the investigation hands back with a diagnosis only. The fix starts when the operator asks, and it
// re-routes to Bug fix.
const precedesChange = {
  row: 'investigation',
  branch: 'hand-back-then-reroute-to-bug-fix',
  covers: ['c>e', 'j'],
  skill: 'poteto-mode',
  goal: 'Find out why upload() in uploader.mjs gives up after one failed send. We will fix it afterwards.',
  outcome: 'The investigation turn ended with a diagnosis and no change. The requested fix then ran under the Bug fix playbook.',
  setup: setup('1'),
  script: [
    playbook(/hand back to the user and re-route to Bug fix or Feature/),
    source('uploader.mjs', /attempt <= 1;/),
    source('retry.mjs', /maxAttempts = 3/),
    {
      text: `${checkpoint}\n\nupload() loops while attempt <= 1 (uploader.mjs:4), so it never reads maxAttempts (retry.mjs:1). This precedes a code change, so I am handing back. Ask for the fix and it runs as a Bug fix.`
    }
  ],
  followUps: [
    {
      prompt: 'Go ahead and fix the loop bound you diagnosed in upload().',
      script: [
        {
          label: 'investigation left no change',
          bash: { command: 'git status --porcelain | wc -l; git log --format=%s | wc -l' },
          expect: /^\s*0\s+3\s*$/
        },
        (ctx) => ({ label: 're-route to bug fix', read: { path: `${ctx.skillDir}/playbooks/bug-fix.md` }, expect: /### Bug fix/ }),
        (ctx) => ({ label: 'write repro', write: { path: `${ctx.cwd}/uploader.test.mjs`, content: test } }),
        { label: 'reproduce', bash: { command: runTests }, expect: /EXIT=1/ },
        {
          label: 'commit repro first',
          bash: { command: 'git add uploader.test.mjs && git commit -qm "test(upload): reproduce single attempt" && git log -1 --format=%s' },
          expect: /reproduce single attempt/
        },
        {
          label: 'delegate fix',
          delegate: { access: 'worktree', brief: 'WORKER_fixer Bound the loop in upload() by maxAttempts so uploader.test.mjs passes, then commit.' },
          expect: /COMMIT=[0-9a-f]{40}/
        },
        (_ctx, results) => ({
          label: 'apply fix',
          bash: { command: `git cherry-pick ${commit(results)} >/dev/null && git log -1 --format=%s` },
          expect: /fix\(upload\): bound retries by maxAttempts/
        }),
        { label: 'verify', bash: { command: runTests }, expect: /EXIT=0/ },
        { text: 'Fixed. The failing repro commit precedes the fix, and the repro now passes.' }
      ]
    }
  ],
  workers: {
    fixer: [
      (ctx) => ({ label: 'fix', edit: { path: `${ctx.cwd}/uploader.mjs`, old: 'attempt <= 1;', replacement: 'attempt <= maxAttempts;' } }),
      { label: 'worker verify', bash: { command: runTests }, expect: /EXIT=0/ },
      { label: 'worker commit', bash: { command: 'git commit -qam "fix(upload): bound retries by maxAttempts"' } },
      { label: 'worker head', bash: { command: 'git rev-parse HEAD' }, expect: /^[0-9a-f]{40}/ },
      (_ctx, results) => ({ text: `COMMIT=${/[0-9a-f]{40}/.exec(results.at(-1) ?? '')?.[0]}` })
    ]
  },
  expect(state) {
    assert.deepEqual(state.commits, ['fix(upload): bound retries by maxAttempts', 'test(upload): reproduce single attempt', ...history])
    assert.match(state.files['uploader.mjs'], /attempt <= maxAttempts;/)
    assert.deepEqual(state.status, [])
    assert.deepEqual(state.forge, [])
  }
}

export default [mechanism, motivation, recommendation, precedesChange]
