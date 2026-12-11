import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const test = `import assert from 'node:assert/strict'
import { it } from 'node:test'
import { greet, part } from './greet.mjs'

it('greets by name', () => assert.equal(greet('Ada'), 'Hello, Ada!'))
it('parts by name', () => assert.equal(part('Ada'), 'Goodbye, Ada!'))
`
const before = "export const greet = (name) => `Hi ${name}`\nexport const part = (name) => `Bye ${name}`\n"
const done = "export const greet = (name) => `Hello, ${name}!`\nexport const part = (name) => `Goodbye, ${name}!`\n"
const half = "export const greet = (name) => `Hello, ${name}!`\nexport const part = (name) => `Bye ${name}`\n"
const plan = '# Greeting wording\n\n- [ ] 1. Reword greet() to `Hello, <name>!`\n- [ ] 2. Reword part() to `Goodbye, <name>!`\n'
const runTests = 'node --test 2>&1; echo EXIT=$?'
const trail = '.audit/greeting.tsv'
const header = 'ts\tphase\tdecision\twhy\tevidence\tresult\n'
const row = (minute, phase, decision, why, evidence, result) =>
  `2026-05-24T09:${String(minute).padStart(2, '0')}:00Z\t${phase}\t${decision}\t${why}\t${evidence}\t${result}\n`

const readPickup = (expect) => (ctx) => ({ label: 'read pickup playbook', read: { path: `${ctx.skillDir}/playbooks/session-pickup.md` }, expect })
const unchanged = (commits) => (state) => {
  assert.deepEqual(state.commits, commits)
  assert.deepEqual(state.status, [])
  assert.deepEqual(state.forge, [])
}

// Builds a workspace a prior agent left behind: the source it ended with and the trail it wrote.
const inherited = (source, rows, extra) =>
  async function setup(cwd, git) {
    await writeFile(join(cwd, 'greet.mjs'), before)
    await writeFile(join(cwd, 'greet.test.mjs'), test)
    await git('init', '-q', '-b', 'main')
    await git('add', '.')
    await git('commit', '-qm', 'chore: add greeting module')
    await git('switch', '-qc', 'feat/greeting')
    await writeFile(join(cwd, 'greet.mjs'), source)
    await mkdir(join(cwd, '.audit'))
    await writeFile(join(cwd, trail), header + rows.join(''))
    await git('add', '.')
    await git('commit', '-qm', 'feat(greet): reword greeting')
    await extra?.(cwd, git)
  }

// Trail "pushed branch", verdict "continue the execution". The first turn is the prior agent. The pickup runs
// in a new session, rebuilds state from the pushed branch, and routes the open todo to Feature.
const continueFromPushedBranch = {
  row: 'session-pickup',
  branch: 'pushed-branch-continue-remaining-execution',
  covers: ['f>g', 'i'],
  skill: 'poteto-mode',
  goal: 'Work through PLAN.md for the greeting wording and push each finished unit to origin.',
  outcome: 'A new session rebuilt state from the pushed branch, redid nothing, finished the open todo, and proved both units on the real tests.',
  async setup(cwd, git) {
    await writeFile(join(cwd, 'greet.mjs'), before)
    await writeFile(join(cwd, 'greet.test.mjs'), test)
    await writeFile(join(cwd, 'PLAN.md'), plan)
    await git('init', '-q', '-b', 'main')
    await git('add', '.')
    await git('commit', '-qm', 'chore: add greeting module and plan')
    await git('init', '-q', '--bare', join(cwd, '..', 'origin.git'))
    await git('remote', 'add', 'origin', join(cwd, '..', 'origin.git'))
    await git('push', '-q', 'origin', 'main')
  },
  script: [
    { label: 'branch', bash: { command: 'git switch -qc feat/greeting && git branch --show-current' }, expect: /feat\/greeting/ },
    (ctx) => ({ label: 'unit 1', edit: { path: `${ctx.cwd}/greet.mjs`, old: '`Hi ${name}`', replacement: '`Hello, ${name}!`' } }),
    (ctx) => ({ label: 'tick unit 1', edit: { path: `${ctx.cwd}/PLAN.md`, old: '- [ ] 1.', replacement: '- [x] 1.' } }),
    {
      label: 'commit and push unit 1',
      bash: { command: 'git commit -qam "feat(greet): reword greet" && git push -q origin feat/greeting 2>&1; echo EXIT=$?' },
      expect: /EXIT=0/
    },
    { label: 'leave the branch', bash: { command: 'git switch -q main && git branch --show-current' }, expect: /^main/ },
    { text: 'Unit 1 is pushed on feat/greeting. Unit 2 is open.' }
  ],
  followUps: [
    {
      fresh: true,
      skill: 'poteto-mode',
      prompt: 'Pick up the earlier greeting wording work from the pushed branch feat/greeting.',
      script: [
        readPickup(/### Session pickup/),
        { label: 'locate pushed branch', bash: { command: "git fetch -q origin && git ls-remote --heads origin | awk '{print $2}'" }, expect: /refs\/heads\/feat\/greeting/ },
        { label: 'what landed', bash: { command: 'git log --format=%s origin/main..origin/feat/greeting' }, expect: /^feat\(greet\): reword greet\s*$/ },
        { label: 'rebuild branch', bash: { command: 'git switch -q feat/greeting && git branch --show-current' }, expect: /feat\/greeting/ },
        (ctx) => ({ label: 'open todos', read: { path: `${ctx.cwd}/PLAN.md` }, expect: /- \[x\] 1\.[\s\S]*- \[ \] 2\./ }),
        (ctx) => ({ label: 'route to feature', read: { path: `${ctx.skillDir}/playbooks/feature.md` }, expect: /### Feature/ }),
        (ctx) => ({ label: 'unit 2', edit: { path: `${ctx.cwd}/greet.mjs`, old: '`Bye ${name}`', replacement: '`Goodbye, ${name}!`' } }),
        (ctx) => ({ label: 'tick unit 2', edit: { path: `${ctx.cwd}/PLAN.md`, old: '- [ ] 2.', replacement: '- [x] 2.' } }),
        { label: 'verify inherited and new claims', bash: { command: runTests }, expect: /EXIT=0/ },
        {
          label: 'commit and push unit 2',
          bash: { command: 'git commit -qam "feat(greet): reword part" && git push -q origin feat/greeting 2>&1; echo EXIT=$?' },
          expect: /EXIT=0/
        },
        { label: 'remote holds both units', bash: { command: 'git log --format=%s origin/main..origin/feat/greeting' }, expect: /reword part\s+feat\(greet\): reword greet/ },
        { text: 'The prior agent stopped after unit 1. Inherited unit 1, redid nothing, resumed at unit 2, and both tests pass.' }
      ]
    }
  ],
  workers: {},
  expect(state) {
    assert.deepEqual(state.commits, ['feat(greet): reword part', 'feat(greet): reword greet', 'chore: add greeting module and plan'])
    assert.match(state.files['PLAN.md'], /- \[x\] 1\.[\s\S]*- \[x\] 2\./)
    assert.equal(state.files['greet.mjs'], done)
    assert.deepEqual(state.status, [])
    assert.deepEqual(state.forge, [])
  }
}

const longTrail = [
  row(0, 'frame', 'counted two wording units', 'size the work first', 'PLAN', 'two units'),
  ...Array.from({ length: 40 }, (_, index) => row(index + 1, 'explore', `tried wording variant ${index + 1}`, 'compare against the test wording', 'greet.test.mjs', 'rejected')),
  row(50, 'greet', 'reworded greet and part to the test wording', 'the tests name the wording', 'greet.mjs', 'tests green'),
  row(51, 'handoff', 'left the work for review', 'both units done', 'greet.test.mjs', 'TRAIL_END tests green')
]

// Step 1: a long trail is parsed in a subagent. Verdict "ratify": the inherited claim holds on the artifact.
const ratify = {
  row: 'session-pickup',
  branch: 'delegate-bulk-trail-parse-then-ratify',
  covers: ['f>h', 'i'],
  skill: 'poteto-mode',
  goal: 'Pick up the finished greeting wording run from its trail in .audit/greeting.tsv and say whether its conclusion stands.',
  outcome: 'A read-only worker reduced the long trail, the inherited "tests green" claim held on the real tests, and nothing was redone or changed.',
  setup: inherited(done, longTrail),
  script: [
    readPickup(/Parse a long transcript in a subagent/),
    { label: 'trail size', bash: { command: `wc -l < ${trail}` }, expect: /^\s*44\s*$/ },
    {
      label: 'delegate trail parse',
      delegate: { brief: `WORKER_timeline Read ${trail} and return the reduced timeline: the decision rows and the last claim.` },
      expect: /TIMELINE 43 rows; last claim: TRAIL_END tests green/
    },
    { label: 'what landed', bash: { command: 'git log --format=%s main..HEAD' }, expect: /^feat\(greet\): reword greeting\s*$/ },
    { label: 'verify inherited claim', bash: { command: runTests }, expect: /EXIT=0/ },
    { label: 'nothing redone', bash: { command: 'git status --porcelain; echo STATUS_END' }, expect: /^STATUS_END/ },
    { text: 'Ratified. The prior run stopped at handoff, its tests-green claim holds on the real tests, and nothing was redone.' }
  ],
  workers: {
    timeline: [
      (ctx) => ({ label: 'read trail', read: { path: `${ctx.cwd}/${trail}` }, expect: /TRAIL_END tests green/ }),
      (_ctx, results) => ({
        text: `TIMELINE ${(results[0] ?? '').split('\n').filter((line) => /\d{4}-\d\d-\d\dT/.test(line)).length} rows; last claim: ${/TRAIL_END[^\n]*/.exec(results[0] ?? '')?.[0]}`
      })
    ]
  },
  expect: unchanged(['feat(greet): reword greeting', 'chore: add greeting module'])
}

// Step 5 and the atlas note "Do not treat prior self-report as proof": the trail says green, the artifact fails.
const override = {
  row: 'session-pickup',
  branch: 'override-prior-self-report',
  covers: ['f>h', 'i'],
  skill: 'poteto-mode',
  goal: 'Pick up the greeting wording run that reported success in .audit/greeting.tsv and confirm or overrule it.',
  outcome: 'The inherited "tests green" self-report failed on the real tests, so the pickup overrode it without redoing or changing the work.',
  setup: inherited(half, [
    row(0, 'greet', 'reworded greet', 'the test names the wording', 'greet.mjs', 'tests green'),
    row(1, 'handoff', 'left the work for review', 'both units done', 'greet.test.mjs', 'tests green')
  ]),
  script: [
    readPickup(/A passing prior self-report is not the proof/),
    (ctx) => ({ label: 'read trail', read: { path: `${ctx.cwd}/${trail}` }, expect: /both units done\tgreet\.test\.mjs\ttests green/ }),
    { label: 'what landed', bash: { command: 'git log --format=%s main..HEAD' }, expect: /^feat\(greet\): reword greeting\s*$/ },
    { label: 'verify inherited claim', bash: { command: runTests }, expect: /EXIT=1/ },
    { label: 'nothing redone', bash: { command: 'git status --porcelain; echo STATUS_END' }, expect: /^STATUS_END/ },
    { text: 'Overridden. The trail claims tests green, but "parts by name" fails on the real tests. part() is the resume point for a bug fix.' }
  ],
  workers: {},
  expect: unchanged(['feat(greet): reword greeting', 'chore: add greeting module'])
}

// Verdict "postmortem a failed run": the trail and history show a reverted attempt, which is read and not re-run.
const postmortem = {
  row: 'session-pickup',
  branch: 'postmortem-failed-run',
  covers: ['f>h', 'i'],
  skill: 'poteto-mode',
  goal: 'Pick up the failed greeting wording run recorded in .audit/greeting.tsv and say why it failed.',
  outcome: 'The pickup read the failed run from its trail and history, confirmed the revert on the real tree, and re-ran none of it.',
  setup: inherited(
    half,
    [
      row(0, 'greet', 'reworded greet only', 'started with the first unit', 'greet.mjs', 'one test green'),
      row(1, 'part', 'gave up on part', 'ran out of budget before the second unit', 'greet.test.mjs', 'INCONCLUSIVE')
    ],
    async (_cwd, git) => {
      await git('revert', '--no-edit', 'HEAD')
    }
  ),
  script: [
    readPickup(/postmortem a failed run/),
    { label: 'what landed', bash: { command: 'git log --format=%s main..HEAD' }, expect: /^Revert "feat\(greet\): reword greeting"\s+feat\(greet\): reword greeting\s*$/ },
    { label: 'read trail from history', bash: { command: `git show HEAD~1:${trail} | cut -f2-` }, expect: /gave up on part\t[^\n]*\tINCONCLUSIVE/ },
    { label: 'revert holds on the tree', bash: { command: 'git diff --stat main HEAD; echo DIFF_END' }, expect: /^DIFF_END/ },
    { text: 'Postmortem. The run stopped before part(), logged INCONCLUSIVE, and was reverted. The tree equals main. Nothing was re-run.' }
  ],
  workers: {},
  expect: unchanged(['Revert "feat(greet): reword greeting"', 'feat(greet): reword greeting', 'chore: add greeting module'])
}

// Verdict "ship a finished recommendation": the recommendation is inherited, and only its evidence is checked.
const recommend = {
  row: 'session-pickup',
  branch: 'ship-finished-recommendation',
  covers: ['f>h', 'i'],
  skill: 'poteto-mode',
  goal: 'Pick up the greeting wording investigation and hand back the recommendation it finished in .audit/recommendation.md.',
  outcome: 'The pickup shipped the inherited recommendation after its cited evidence resolved in the real test file, with no new work.',
  setup: inherited(before, [row(0, 'investigate', 'recommend the test wording', 'the tests are the contract', 'greet.test.mjs:5', 'open')], async (cwd, git) => {
    await writeFile(join(cwd, '.audit/recommendation.md'), 'Recommendation: adopt `Hello, <name>!` and `Goodbye, <name>!`. Evidence: greet.test.mjs.\n')
    await git('add', '.')
    await git('commit', '-qm', 'docs: record wording recommendation')
  }),
  script: [
    readPickup(/ship a finished recommendation/),
    (ctx) => ({ label: 'read recommendation', read: { path: `${ctx.cwd}/.audit/recommendation.md` }, expect: /Recommendation: adopt/ }),
    { label: 'evidence resolves', bash: { command: 'grep -c -e "Hello, Ada!" -e "Goodbye, Ada!" greet.test.mjs' }, expect: /^2\s*$/ },
    { label: 'nothing redone', bash: { command: 'git status --porcelain; echo STATUS_END' }, expect: /^STATUS_END/ },
    { text: 'Shipping the inherited recommendation unchanged. Its evidence resolves in greet.test.mjs.' }
  ],
  workers: {},
  expect: unchanged(['docs: record wording recommendation', 'feat(greet): reword greeting', 'chore: add greeting module'])
}

// "Locate active-workspace transcript": a new session finds the prior session's transcript in this workspace.
// The bracket keeps the search pattern from matching the command that runs it.
const locateTranscript = {
  row: 'session-pickup',
  branch: 'locate-active-workspace-transcript',
  covers: [],
  skill: 'poteto-mode',
  goal: 'Record the prior session marker for a later pickup.',
  outcome: "The new session found exactly one transcript in this workspace with the prior session's marker.",
  setup: inherited(half, []),
  script: [{ label: 'prior work', bash: { command: 'printf PRIOR_%s MARKER' }, expect: /PRIOR_MARKER/ }, { text: 'Recorded.' }],
  followUps: [
    {
      fresh: true,
      skill: 'poteto-mode',
      prompt: 'Pick up the prior session in this workspace.',
      script: [
        readPickup(/### Session pickup/),
        { label: 'locate transcript', transcript: { pattern: 'PRIOR_[M]ARKER' }, expect: /^1\s*$/ },
        { text: 'Found the prior transcript. Continuing from it.' }
      ]
    }
  ],
  workers: {},
  expect: unchanged(['feat(greet): reword greeting', 'chore: add greeting module'])
}

export default [continueFromPushedBranch, ratify, override, postmortem, recommend, locateTranscript]
