import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const greetSource = "export const greet = (name) => `Hi ${name}`\nexport const part = (name) => `Bye ${name}`\n"
const greetTest = `import assert from 'node:assert/strict'
import { it } from 'node:test'
import { greet, part } from './greet.mjs'

it('greets by name', () => assert.equal(greet('Ada'), 'Hello, Ada!'))
it('parts by name', () => assert.equal(part('Ada'), 'Goodbye, Ada!'))
`
// The predicate is the exit code. The pass count shows whether one iteration moved it.
const predicate = 'node --test --test-reporter=tap > ../predicate.txt 2>&1; echo EXIT=$?; grep -E "^# (pass|fail) " ../predicate.txt'
// log.sh stamps the wall clock, so the trail stays beside the workspace, outside the files both hosts compare.
const trail = '../audit/autonomous-run.tsv'
const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`
const log = (phase, decision, why, evidence, result) => (ctx) => ({
  label: `log ${phase}`,
  bash: {
    command: `bash ${ctx.skillDir}/../show-me-your-work/scripts/log.sh ${trail} ${[phase, decision, why, evidence, result].map(quote).join(' ')} && tail -n 1 ${trail} | cut -f2,6`
  },
  expect: new RegExp(`^${phase}\t${result}\\s*$`)
})
const readPlaybook = (expect) => (ctx) => ({ label: 'read playbook', read: { path: `${ctx.skillDir}/playbooks/autonomous-run.md` }, expect })
const edit = (label, file, old, replacement) => (ctx) => ({ label, edit: { path: `${ctx.cwd}/${file}`, old, replacement } })
const commit = (subject) => ({
  label: 'commit accepted unit',
  bash: { command: `git commit -qam "${subject}" && git log -1 --format=%s` },
  expect: new RegExp(subject.replace(/[()]/g, '\\$&'))
})
const discard = (file) => ({ label: 'discard unhelpful change', bash: { command: `git checkout -q -- ${file} && git status --porcelain; echo STATUS_END` }, expect: /^STATUS_END/ })

const repo = (files) =>
  async function setup(cwd, git) {
    for (const [name, content] of Object.entries(files)) await writeFile(join(cwd, name), content)
    await git('init', '-q', '-b', 'main')
    await git('add', '.')
    await git('commit', '-qm', 'chore: add greeting module')
  }

// Steps 1, 3, 5, and 6. One iteration advances and is committed, one does not and is discarded, and the run
// pivots past that plateau to the predicate.
const predicateMet = {
  row: 'autonomous-run',
  branch: 'commit-advance-discard-plateau-pivot-to-predicate',
  covers: ['g>h', 'g>i', 'k>l', 'l>n', 'k>o', 'o'],
  skill: 'poteto-mode',
  goal: 'Run autonomously until node --test exits 0 for the greeting module.',
  outcome: 'Two iterations advanced the predicate and were committed, one did not and was discarded, each was logged, and the run stopped only when the tests were green.',
  setup: repo({ 'greet.mjs': greetSource, 'greet.test.mjs': greetTest }),
  script: [
    readPlaybook(/### Autonomous run/),
    { label: 'predicate baseline', bash: { command: predicate }, expect: /EXIT=1\s+# pass 0\s+# fail 2/ },
    edit('iteration 1', 'greet.mjs', '`Hi ${name}`', '`Hello, ${name}!`'),
    { label: 'predicate advances', bash: { command: predicate }, expect: /EXIT=1\s+# pass 1\s+# fail 1/ },
    commit('feat(greet): reword greet'),
    log('iteration-1', 'reworded greet', 'the first failing test names the wording', 'greet.mjs', 'pass 1 of 2'),
    edit('iteration 2', 'greet.mjs', '`Bye ${name}`', '`Farewell, ${name}!`'),
    { label: 'predicate did not advance', bash: { command: predicate }, expect: /EXIT=1\s+# pass 1\s+# fail 1/ },
    discard('greet.mjs'),
    log('iteration-2', 'threw out the Farewell wording', 'the pass count did not move', 'greet.test.mjs', 'reverted'),
    edit('iteration 3 pivot', 'greet.mjs', '`Bye ${name}`', '`Goodbye, ${name}!`'),
    { label: 'predicate met', bash: { command: predicate }, expect: /EXIT=0\s+# pass 2\s+# fail 0/ },
    commit('feat(greet): reword part'),
    log('iteration-3', 'reworded part to the test wording', 'pivoted after the discarded try', 'greet.mjs', 'tests green'),
    { label: 'one row per iteration', bash: { command: `cut -f2,6 ${trail}` }, expect: /^phase\tresult\niteration-1\tpass 1 of 2\niteration-2\treverted\niteration-3\ttests green\s*$/ },
    { text: 'Exit condition: node --test exits 0. Three iterations, two landed, one discarded. Predicate met.' }
  ],
  workers: {},
  expect(state) {
    assert.deepEqual(state.commits, ['feat(greet): reword part', 'feat(greet): reword greet', 'chore: add greeting module'])
    assert.equal(state.files['greet.test.mjs'], greetTest)
    assert.deepEqual(state.status, [])
    assert.deepEqual(state.forge, [])
  }
}

const wordingSource = 'export const farewell = null\n'
const wordingGreet = "import { farewell } from './wording.mjs'\n\nexport const greet = (name) => `Hi ${name}`\nexport const part = (name) => `${farewell}, ${name}!`\n"
const wordingTest = `import assert from 'node:assert/strict'
import { it } from 'node:test'
import { greet, part } from './greet.mjs'
import { farewell } from './wording.mjs'

it('greets by name', () => assert.equal(greet('Ada'), 'Hello, Ada!'))
it('parts with the word the product chose', () => {
  assert.ok(farewell, 'the product has not chosen the farewell word')
  assert.equal(part('Ada'), farewell + ', Ada!')
})
`

// Step 4, atlas "Surface only real blocker or needed operator call": the farewell word is a product call. The
// run asks, keeps the predicate as written, and continues to it once the operator answers.
const operatorCall = {
  row: 'autonomous-run',
  branch: 'surface-operator-call-then-continue-to-predicate',
  covers: ['g>h', 'k>l', 'l>m', 'm', 'k>o', 'o'],
  skill: 'poteto-mode',
  goal: 'Run autonomously until node --test exits 0 for the greeting module and its product wording.',
  outcome: 'The run landed what it could, surfaced the one product call without relaxing the predicate, and reached green after the answer.',
  setup: repo({ 'greet.mjs': wordingGreet, 'wording.mjs': wordingSource, 'greet.test.mjs': wordingTest }),
  script: [
    readPlaybook(/genuine product or preference calls no experiment can settle/),
    { label: 'predicate baseline', bash: { command: predicate }, expect: /EXIT=1\s+# pass 0\s+# fail 2/ },
    edit('iteration 1', 'greet.mjs', '`Hi ${name}`', '`Hello, ${name}!`'),
    { label: 'predicate advances', bash: { command: predicate }, expect: /EXIT=1\s+# pass 1\s+# fail 1/ },
    commit('feat(greet): reword greet'),
    log('iteration-1', 'reworded greet', 'the first failing test names the wording', 'greet.mjs', 'pass 1 of 2'),
    { label: 'what blocks the rest', bash: { command: 'grep -c "the product has not chosen the farewell word" ../predicate.txt' }, expect: /^[1-9]/ },
    log('blocker', 'asked the operator for the farewell word', 'no experiment can pick product wording', 'wording.mjs', 'open'),
    { label: 'predicate not relaxed', bash: { command: 'git diff --stat -- greet.test.mjs; echo DIFF_END' }, expect: /^DIFF_END/ },
    { text: 'One product call blocks the predicate: which farewell word should wording.mjs hold?' }
  ],
  followUps: [
    {
      prompt: 'The product farewell word is Goodbye. Keep running.',
      script: [
        edit('iteration 2', 'wording.mjs', 'null', "'Goodbye'"),
        { label: 'predicate met', bash: { command: predicate }, expect: /EXIT=0\s+# pass 2\s+# fail 0/ },
        commit('feat(greet): set the farewell word'),
        log('iteration-2', 'set the farewell word the operator chose', 'the operator answered the product call', 'wording.mjs', 'tests green'),
        { text: 'Exit condition met after the product call. Two iterations landed, none discarded.' }
      ]
    }
  ],
  workers: {},
  expect(state) {
    assert.deepEqual(state.commits, ['feat(greet): set the farewell word', 'feat(greet): reword greet', 'chore: add greeting module'])
    assert.equal(state.files['greet.test.mjs'], wordingTest)
    assert.deepEqual(state.status, [])
    assert.deepEqual(state.forge, [])
  }
}

const contradictoryTest = `import assert from 'node:assert/strict'
import { it } from 'node:test'
import { greet } from './greet.mjs'

it('greets warmly', () => assert.equal(greet('Ada'), 'Hello, Ada!'))
it('greets briefly', () => assert.equal(greet('Ada'), 'Hi, Ada!'))
`

// Step 6: a genuine dead end is surfaced, and the predicate is never relaxed to declare victory.
const deadEnd = {
  row: 'autonomous-run',
  branch: 'genuine-dead-end-surfaced-predicate-not-relaxed',
  covers: ['g>h', 'g>i', 'k>l', 'l>n', 'l>m', 'm'],
  skill: 'poteto-mode',
  goal: 'Run autonomously until node --test exits 0 for the greet() wording tests.',
  outcome: 'After one landed unit and one discarded pivot, the run surfaced two tests that contradict each other and left the predicate untouched and unmet.',
  setup: repo({ 'greet.mjs': "export const greet = (name) => `Hey ${name}`\n", 'greet.test.mjs': contradictoryTest }),
  script: [
    readPlaybook(/never relax the predicate to declare victory/),
    { label: 'predicate baseline', bash: { command: predicate }, expect: /EXIT=1\s+# pass 0\s+# fail 2/ },
    edit('iteration 1', 'greet.mjs', '`Hey ${name}`', '`Hello, ${name}!`'),
    { label: 'predicate advances', bash: { command: predicate }, expect: /EXIT=1\s+# pass 1\s+# fail 1/ },
    commit('feat(greet): greet warmly'),
    log('iteration-1', 'reworded greet to the warm wording', 'the first failing test names it', 'greet.mjs', 'pass 1 of 2'),
    edit('iteration 2 pivot', 'greet.mjs', '`Hello, ${name}!`', '`Hi, ${name}!`'),
    { label: 'predicate did not advance', bash: { command: predicate }, expect: /EXIT=1\s+# pass 1\s+# fail 1/ },
    discard('greet.mjs'),
    log('iteration-2', 'threw out the brief wording', 'it trades one failing test for the other', 'greet.test.mjs', 'reverted'),
    { label: 'why no change can pass', bash: { command: "grep -c \"assert.equal(greet('Ada')\" greet.test.mjs" }, expect: /^2\s*$/ },
    log('dead-end', 'stopped and reported the contradiction', 'two tests demand different output for one call', 'greet.test.mjs:5-6', 'open'),
    { label: 'predicate not relaxed', bash: { command: 'git diff --stat -- greet.test.mjs; echo DIFF_END' }, expect: /^DIFF_END/ },
    { label: 'predicate still unmet', bash: { command: predicate }, expect: /EXIT=1/ },
    { text: 'Dead end. greet.test.mjs lines 5 and 6 demand different output for greet("Ada"). Predicate unmet, test file unchanged.' }
  ],
  workers: {},
  expect(state) {
    assert.deepEqual(state.commits, ['feat(greet): greet warmly', 'chore: add greeting module'])
    assert.equal(state.files['greet.test.mjs'], contradictoryTest)
    assert.deepEqual(state.status, [])
    assert.deepEqual(state.forge, [])
  }
}

const brokenCheck = 'node --test --test-reporter=tap\nexit 0\n'
const prBody = 'Side fix found during the autonomous greeting run.'

// Step 4, atlas "address goal-supporting side fixes separately": a verifier that hides failures is fixed on
// its own branch and PR, then the run returns to the predicate.
const sideFix = {
  row: 'autonomous-run',
  branch: 'side-fix-in-own-pr-then-return-to-predicate',
  covers: ['g>h', 'k>o', 'o'],
  skill: 'poteto-mode',
  goal: 'Run autonomously until sh check.sh fails on no greeting test. You may push branches and open PRs for side fixes.',
  outcome: 'The verifier bug found mid-run went out on its own branch and PR, and the run then returned to the predicate and met it.',
  async setup(cwd, git) {
    await repo({ 'greet.mjs': greetSource, 'greet.test.mjs': greetTest, 'check.sh': brokenCheck })(cwd, git)
    await git('init', '-q', '--bare', join(cwd, '..', 'origin.git'))
    await git('remote', 'add', 'origin', join(cwd, '..', 'origin.git'))
    await git('push', '-q', 'origin', 'main')
    await git('switch', '-qc', 'feat/greeting')
  },
  forge: [{ match: '^pr create', stdout: 'https://example.invalid/pull/7\n' }],
  script: [
    readPlaybook(/Put out-of-band fixes in their own PR/),
    { label: 'verifier hides the failures', bash: { command: 'sh check.sh > ../check.txt 2>&1; echo EXIT=$?; grep -c "^not ok" ../check.txt' }, expect: /EXIT=0\s+2\s*$/ },
    { label: 'side branch from trunk', bash: { command: 'git switch -qc fix/check-exit main && git branch --show-current' }, expect: /fix\/check-exit/ },
    edit('fix verifier', 'check.sh', '--test-reporter=tap\nexit 0\n', '--test-reporter=tap\n'),
    { label: 'verifier now fails', bash: { command: 'sh check.sh > ../check.txt 2>&1; echo EXIT=$?' }, expect: /EXIT=1/ },
    {
      label: 'push side fix',
      bash: { command: 'git commit -qam "fix(check): propagate the test exit code" && git push -q origin fix/check-exit 2>&1; echo EXIT=$?' },
      expect: /EXIT=0/
    },
    {
      label: 'open side fix PR',
      bash: { command: `gh pr create --head fix/check-exit --base main --title "fix(check): propagate the test exit code" --body "${prBody}"` },
      expect: /https:\/\/example\.invalid\/pull\/7/
    },
    log('side-fix', 'fixed check.sh on its own branch and PR', 'it exited 0 while two tests failed', 'fix/check-exit', 'PR open'),
    { label: 'return to the run branch', bash: { command: 'git switch -q feat/greeting && git branch --show-current' }, expect: /feat\/greeting/ },
    edit('iteration 1', 'greet.mjs', '`Hi ${name}`', '`Hello, ${name}!`'),
    edit('iteration 1 part', 'greet.mjs', '`Bye ${name}`', '`Goodbye, ${name}!`'),
    { label: 'predicate met', bash: { command: predicate }, expect: /EXIT=0\s+# pass 2\s+# fail 0/ },
    commit('feat(greet): reword greeting'),
    log('iteration-1', 'reworded greet and part', 'the tests name the wording', 'greet.mjs', 'tests green'),
    { label: 'side fix stays out of the run branch', bash: { command: 'git log --format=%s main..feat/greeting; git log --format=%s main..origin/fix/check-exit' }, expect: /^feat\(greet\): reword greeting\s+fix\(check\): propagate the test exit code\s*$/ },
    { text: 'Exit condition met. One iteration landed. The check.sh fix is in its own PR.' }
  ],
  workers: {},
  expect(state) {
    assert.deepEqual(state.commits, ['feat(greet): reword greeting', 'chore: add greeting module'])
    assert.equal(state.files['check.sh'], brokenCheck)
    assert.deepEqual(state.status, [])
    assert.deepEqual(state.forge, [`pr create --head fix/check-exit --base main --title fix(check): propagate the test exit code --body ${prBody}`])
  }
}

// Step 2, atlas "External event to watch? no": the run sizes a fixed heartbeat and arms it. `loop` is
// `pstack_loop_start` on Pi and no call on Claude Code, whose guide has no `/loop` row, so this scenario does not
// count as a replay of `c>e`. It shows that the rest of the run matches on both hosts once Pi has armed its wake.
const fixedHeartbeat = {
  row: 'autonomous-run',
  branch: 'no-event-fixed-heartbeat-then-predicate',
  covers: ['g>h', 'k>o', 'o'],
  skill: 'poteto-mode',
  goal: 'Run autonomously on a fixed heartbeat, with no event to watch, until node --test exits 0 for the greeting module.',
  outcome: 'With no event to watch, Pi armed a fixed heartbeat and Claude Code made no call, and both drove the same iteration to green tests.',
  setup: repo({ 'greet.mjs': greetSource, 'greet.test.mjs': greetTest }),
  script: [
    readPlaybook(/No event gets a fixed-interval heartbeat sized to when the result is worth re-checking/),
    { label: 'predicate baseline', bash: { command: predicate }, expect: /EXIT=1\s+# pass 0\s+# fail 2/ },
    { label: 'no event to watch', bash: { command: 'git remote; echo REMOTES_END' }, expect: /^REMOTES_END/ },
    { label: 'arm fixed heartbeat', loop: { interval: '30m', condition: 'node --test exits 0 for the greeting module' } },
    edit('iteration 1', 'greet.mjs', '`Hi ${name}`', '`Hello, ${name}!`'),
    edit('iteration 1 part', 'greet.mjs', '`Bye ${name}`', '`Goodbye, ${name}!`'),
    { label: 'predicate met', bash: { command: predicate }, expect: /EXIT=0\s+# pass 2\s+# fail 0/ },
    commit('feat(greet): reword greeting'),
    log('iteration-1', 'reworded greet and part', 'the tests name the wording', 'greet.mjs', 'tests green'),
    { text: 'Exit condition: node --test exits 0. One iteration landed, none discarded. Predicate met.' }
  ],
  workers: {},
  expect(state) {
    assert.deepEqual(state.commits, ['feat(greet): reword greeting', 'chore: add greeting module'])
    assert.equal(state.files['greet.test.mjs'], greetTest)
    assert.deepEqual(state.status, [])
    assert.deepEqual(state.forge, [])
  }
}

const checks = 'gh pr checks 7; echo EXIT=$?'
const pending = { stdout: 'test\tpending\t0\thttps://example.invalid/run/1\n', code: 8 }
const passed = { stdout: 'test\tpass\t41s\thttps://example.invalid/run/1\n' }

// Step 2, atlas "External event to watch? yes": CI on PR 7 is the event, so a watcher worker polls it and reports
// when it turns green. The replay waits on the worker. A worker the parent is not waiting on wakes it when it ends,
// which `test/integration/agent-wakes.test.ts` checks on Pi and the Claude Code guide's `run_in_background` row
// states for the reference. The fallback heartbeat is `loop`, so only Pi arms it.
const eventWatcher = {
  row: 'autonomous-run',
  branch: 'event-watcher-reports-ci-green',
  covers: ['c>d', 'k>l', 'k>o', 'o'],
  skill: 'poteto-mode',
  goal: 'Run autonomously until the CI checks on PR 7 for the greeting branch pass.',
  outcome: 'CI was the event, so a watcher worker polled it from pending to green and reported back, and the parent confirmed the predicate itself before it stopped.',
  setup: repo({ 'greet.mjs': greetSource, 'greet.test.mjs': greetTest }),
  forge: [{ match: '^pr checks 7', replies: [pending, pending, passed] }],
  script: [
    readPlaybook(/An event to watch \(CI, a merge, a ref advancing\) gets a watcher subagent that wakes you on the event/),
    { label: 'predicate baseline', bash: { command: checks }, expect: /test\tpending[\s\S]*EXIT=8/ },
    {
      label: 'watcher reports the event',
      delegate: { access: 'worktree', brief: 'WORKER_watcher Watch the CI checks on PR 7 with `gh pr checks 7`. Report when they stop being pending. Change nothing.' },
      expect: /EVENT ci checks on PR 7: pass/
    },
    { label: 'arm fallback heartbeat', loop: { interval: '2h', condition: 'gh pr checks 7 reports every check as pass' } },
    { label: 'predicate met', bash: { command: checks }, expect: /test\tpass[\s\S]*EXIT=0/ },
    log('watch', 'stopped after the watcher reported green CI', 'the parent re-ran the checks itself', 'PR 7 checks', 'checks green'),
    { label: 'nothing changed', bash: { command: 'git status --porcelain; echo STATUS_END' }, expect: /^STATUS_END/ },
    { text: 'Exit condition: gh pr checks 7 passes. The watcher reported the event, no iteration changed code, and the predicate is met.' }
  ],
  workers: {
    watcher: [
      { label: 'poll pending', bash: { command: checks }, expect: /test\tpending[\s\S]*EXIT=8/ },
      { label: 'poll green', bash: { command: checks }, expect: /test\tpass[\s\S]*EXIT=0/ },
      (_ctx, results) => ({ text: `EVENT ci checks on PR 7: ${/test\t(\w+)/.exec(results.at(-1) ?? '')?.[1]}` })
    ]
  },
  expect(state) {
    assert.deepEqual(state.commits, ['chore: add greeting module'])
    assert.deepEqual(state.status, [])
    assert.deepEqual(state.forge, ['pr checks 7', 'pr checks 7', 'pr checks 7', 'pr checks 7'])
  }
}

export const accounted = [
  {
    branch: 'c>e',
    status: 'difference',
    approved: 'D6',
    evidence:
      'Pi arms the heartbeat and the reference does not. Pi: the `/loop` row in `docs/harness/pi.md` maps the step to `pstack_loop_start` with an interval and a checkable exit condition, Pi re-prompts the session at that interval while it stays open, and `test/integration/agent-wakes.test.ts` checks the arm, the wake, and the stop at the predicate. Claude Code: the reference guide `harness/pstack/claude-code/docs/harness/claude-code.md` has no `/loop` row, and its line 3 says to drop a Cursor name with no row and say so, so the model makes no call and nothing re-prompts the session. autonomous-run/no-event-fixed-heartbeat-then-predicate replays the rest of this exit with identical steps and state on both hosts. The same difference holds for the long fallback heartbeat on `c>d`, whose watcher half autonomous-run/event-watcher-reports-ci-green replays.'
  }
]

export default [predicateMet, operatorCall, deadEnd, sideFix, fixedHeartbeat, eventWatcher]
