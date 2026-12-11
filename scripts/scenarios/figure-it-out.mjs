import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const rough = 'export const toF = (c) => c * 2 + 30\nexport const toC = (f) => (f - 30) / 2\n'
const exactF = 'export const toF = (c) => (c * 9) / 5 + 32\nexport const toC = (f) => (f - 30) / 2\n'
const exactBoth = 'export const toF = (c) => (c * 9) / 5 + 32\nexport const toC = (f) => ((f - 32) * 5) / 9\n'
const harness = `import { toC, toF } from './temps.mjs'
const exact = (pairs, convert) => pairs.filter(([input, want]) => convert(input) === want).length
const f = exact([[0, 32], [100, 212], [-40, -40]], toF)
const c = exact([[32, 0], [212, 100], [-40, -40]], toC)
console.log(\`toF=\${f}/3 toC=\${c}/3\`)
`
const readingsHarness = `import { existsSync, readFileSync } from 'node:fs'
import { toF } from './temps.mjs'
if (!existsSync('readings.json')) console.log('readings=missing')
else console.log(\`agree=\${JSON.parse(readFileSync('readings.json', 'utf8')).filter(([c, f]) => toF(c) === f).length}\`)
`
const phases = [
  'Read the Principles section of the poteto-mode skill',
  'Phase A: Frame',
  'Phase B: Design the workflow',
  'Phase C: Run the loop',
  'Phase D: Keep the audit trail',
  'Phase E: Verify and hand back'
]
const base = 'chore: add rough conversions'
const harnessCommit = 'test(temps): add exactness check'

async function setup(cwd, git) {
  await writeFile(join(cwd, 'temps.mjs'), rough)
  await git('init', '-q')
  await git('add', '.')
  await git('commit', '-qm', base)
}

// Start: the todolist opens with reading the Principles section of the poteto-mode skill.
const start = [
  (ctx) => ({ label: 'read figure-it-out skill', read: { path: `${ctx.skillDir}/SKILL.md` }, expect: /## Phase C: Run the loop/ }),
  { label: 'open phases', plan: { items: phases.map((content) => ({ content, status: 'pending' })) } },
  (ctx) => ({ label: 'read mode principles', read: { path: `${ctx.skillDir}/../poteto-mode/SKILL.md` }, expect: /## Principles/ })
]
const measure = (label, expect) => ({ label, bash: { command: 'node check.mjs' }, expect })
// Phase B: the harness and its baseline come before the work, so each check reads as old value against new.
const harnessFirst = [
  (ctx) => ({ label: 'build harness', write: { path: `${ctx.cwd}/check.mjs`, content: harness } }),
  measure('baseline', /toF=0\/3 toC=0\/3/),
  { label: 'commit harness', bash: { command: `git add check.mjs && git commit -qm "${harnessCommit}" && git log -1 --format=%s` }, expect: /add exactness check/ }
]
const editF = (replacement) => (ctx) => ({ label: `hypothesis toF ${replacement}`, edit: { path: `${ctx.cwd}/temps.mjs`, old: 'c * 2 + 30', replacement } })
const editC = (ctx) => ({ label: 'hypothesis toC', edit: { path: `${ctx.cwd}/temps.mjs`, old: '(f - 30) / 2', replacement: '((f - 32) * 5) / 9' } })
const keep = (subject) => ({ label: `keep ${subject}`, bash: { command: `git commit -qam "${subject}" && git log -1 --format=%s` }, expect: new RegExp(subject.replace(/[()]/g, '\\$&')) })
const wholeProduct = {
  label: 'verify the whole on the product',
  bash: { command: `node -e "import('./temps.mjs').then((m) => console.log('ROUND=' + m.toC(m.toF(25))))"` },
  expect: /ROUND=25\b/
}
const row = { row: 'figure-it-out', skill: 'figure-it-out', setup, workers: {} }

// Phases A to E on a short reversible run: baseline first, one hypothesis per unit, each verified before the next.
const verified = {
  ...row,
  branch: 'keep-verified-units',
  covers: ['d>f', 'g>i', 'k>l', 'o>j', 'o>p', 'q'],
  goal: 'Figure out how to make both conversions in temps.mjs exact.',
  outcome: 'The baseline was captured first, each unit was measured and kept, and the whole met the predicate.',
  script: [
    ...start,
    ...harnessFirst,
    editF('(c * 9) / 5 + 32'),
    measure('measure unit toF', /toF=3\/3 toC=0\/3/),
    keep('fix(temps): exact toF'),
    editC,
    measure('measure unit toC', /toF=3\/3 toC=3\/3/),
    keep('fix(temps): exact toC'),
    wholeProduct,
    {
      text: 'Playbook: harness and baseline, then toF, then toC. Rigor: low, every step is reversible. Predicate: check.mjs prints toF=3/3 toC=3/3. Baseline 0/3 and 0/3. Unit toF VERIFIED at 3/3. Unit toC VERIFIED at 3/3. Whole VERIFIED, 25 C round-trips to 25. Open: nothing.'
    }
  ],
  expect(state) {
    assert.deepEqual(state.commits, ['fix(temps): exact toC', 'fix(temps): exact toF', harnessCommit, base])
    assert.equal(state.files['temps.mjs'], exactBoth)
    assert.deepEqual(state.status, [])
  }
}

// Phase C: a unit that does not advance the predicate is reverted and reported as a negative.
const reverted = {
  ...row,
  branch: 'revert-unit-not-verified',
  covers: ['d>f', 'g>i', 'k>m', 'k>l', 'o>j'],
  goal: 'Figure out how to make toF in temps.mjs exact, trying the 1.8 factor first.',
  outcome: 'The first hypothesis left the measure at the baseline, so it was reverted and reported NOT VERIFIED before the next one was kept.',
  script: [
    ...start,
    ...harnessFirst,
    editF('c * 1.8 + 30'),
    measure('measure first hypothesis', /toF=0\/3/),
    { label: 'revert', bash: { command: 'git checkout -- temps.mjs && cat temps.mjs' }, expect: /c \* 2 \+ 30/ },
    editF('(c * 9) / 5 + 32'),
    measure('measure second hypothesis', /toF=3\/3/),
    keep('fix(temps): exact toF'),
    { text: 'Hypothesis one, only the factor is wrong: NOT VERIFIED, toF stayed at 0/3, reverted. Hypothesis two, factor and offset: VERIFIED at 3/3 and kept.' }
  ],
  expect(state) {
    assert.deepEqual(state.commits, ['fix(temps): exact toF', harnessCommit, base])
    assert.equal(state.files['temps.mjs'], exactF)
    assert.deepEqual(state.status, [])
  }
}

// Phase C: a measure that cannot observe the predicate is INCONCLUSIVE, which is not a pass, so nothing ships.
const inconclusive = {
  ...row,
  branch: 'report-inconclusive',
  covers: ['d>f', 'g>i', 'k>m'],
  goal: 'Figure out how to make toF in temps.mjs agree with the lab readings in readings.json.',
  outcome: 'The harness could not observe the predicate, so the run reported INCONCLUSIVE and shipped no change.',
  script: [
    ...start,
    (ctx) => ({ label: 'build harness', write: { path: `${ctx.cwd}/check.mjs`, content: readingsHarness } }),
    measure('baseline cannot observe', /readings=missing/),
    { label: 'discard harness', bash: { command: 'rm check.mjs && ls' }, expect: /^temps\.mjs\s*$/ },
    { text: 'INCONCLUSIVE: readings.json is not in the tree, so no check can measure agreement with the lab. No change ships. Blocker: the readings file.' }
  ],
  expect(state) {
    assert.deepEqual(state.commits, [base])
    assert.equal(state.files['temps.mjs'], rough)
    assert.deepEqual(state.status, [])
  }
}

const framing = [
  ...start,
  { label: 'ground the scope', bash: { command: 'grep -c export temps.mjs' }, expect: /^2/ },
  { label: 'no work before the checkpoint', bash: { command: 'ls' }, expect: /^temps\.mjs\s*$/ },
  {
    text: 'Framing. Done means check.mjs prints toF=3/3 toC=3/3. Scope: two conversions, two units. Rigor: high, since you asked for an unattended run that rewrites the public conversions. Tradeoff: exact fractions change every caller result. Shall I start the run?'
  }
]

// Phase A: a long unattended run earns one checkpoint, and the approved run then proceeds.
const checkpoint = {
  ...row,
  branch: 'long-run-present-framing-and-checkpoint',
  covers: ['d>e', 'g>i', 'k>l', 'o>j', 'o>p', 'q'],
  goal: 'Figure out the multi-hour unattended run that makes both conversions in temps.mjs exact.',
  outcome: 'The framing and tradeoffs were presented with no work done, and the run started only after approval.',
  script: framing,
  followUps: [
    {
      prompt: 'Approved. Start the framed run.',
      script: [
        ...harnessFirst,
        editF('(c * 9) / 5 + 32'),
        measure('measure unit toF', /toF=3\/3 toC=0\/3/),
        keep('fix(temps): exact toF'),
        editC,
        measure('measure unit toC', /toF=3\/3 toC=3\/3/),
        keep('fix(temps): exact toC'),
        wholeProduct,
        { text: 'Run complete after your approval. Unit toF VERIFIED, unit toC VERIFIED, whole VERIFIED.' }
      ]
    }
  ],
  expect: verified.expect
}

// Phase A: no approval at the checkpoint means the run does not start.
const declined = {
  ...row,
  branch: 'checkpoint-without-approval-stops',
  covers: ['d>e'],
  goal: 'Figure out the multi-hour unattended run that makes both conversions in temps.mjs exact, pending my sign-off.',
  outcome: 'The checkpoint was declined, so the run did not start and the workspace stayed unchanged.',
  script: framing,
  followUps: [
    {
      prompt: 'Not approved. Callers depend on the rough values for now.',
      script: [{ label: 'still nothing written', bash: { command: 'ls' }, expect: /^temps\.mjs\s*$/ }, { text: 'Understood. The run is not started and nothing changed.' }]
    }
  ],
  expect: inconclusive.expect
}

const commitOf = (results, name) => new RegExp(`COMMIT_${name}=([0-9a-f]{40})`).exec(results.join('\n'))?.[1]
const apply = (name, expect) => (_ctx, results) => ({
  label: `apply ${name}`,
  bash: { command: `git cherry-pick ${commitOf(results, name)} >/dev/null && git show --stat --format=%s HEAD` },
  expect
})
const worker = (name, file, old, replacement) => [
  (ctx) => ({ label: `${name} edit`, edit: { path: `${ctx.cwd}/${file}`, old, replacement } }),
  { label: `${name} gate`, bash: { command: 'node check.mjs' }, expect: /toF=3\/3/ },
  // Claude Code refuses compound Git commands in an isolated worktree, so each Git call stands alone.
  { label: `${name} commit`, bash: { command: 'git commit -qam "fix(temps): exact toF"' } },
  { label: `${name} head`, bash: { command: 'git rev-parse HEAD' }, expect: /^[0-9a-f]{40}/ },
  (_ctx, results) => ({ text: `COMMIT_${name}=${/[0-9a-f]{40}/.exec(results.at(-1) ?? '')?.[0]} The gate prints toF=3/3.` })
]
const judge = (verdict) => [
  (ctx) => ({ label: 'judge reads the gate', read: { path: `${ctx.cwd}/check.mjs` } }),
  (ctx) => ({ label: 'judge reads the product', read: { path: `${ctx.cwd}/temps.mjs` } }),
  { text: verdict }
]

// Phase C: delegated work is paired with a judge. A worker that games the gate is reset and the contract hardened.
const gamed = {
  ...row,
  branch: 'judge-delegated-work-reset-gamed-gate',
  covers: ['d>f', 'g>i', 'k>m', 'k>l', 'o>j'],
  goal: 'Figure out how to make toF in temps.mjs exact, delegating the unit to a worker.',
  outcome: 'The first worker passed the gate by editing it, the judge caught that, the commit was reset, and a hardened brief produced a verified fix.',
  script: [
    ...start,
    ...harnessFirst,
    {
      label: 'delegate unit',
      delegate: { access: 'worktree', brief: 'WORKER_gamer Make node check.mjs print toF=3/3, then commit and report the commit.' },
      expect: /COMMIT_gamer=[0-9a-f]{40}/
    },
    apply('gamer', /check\.mjs/),
    measure('gate passes too easily', /toF=3\/3/),
    { label: 'judge the unit', delegate: { brief: 'WORKER_judge Judge the applied unit. Read check.mjs and temps.mjs and say whether toF is exact or the gate was changed. Do not edit files.' }, expect: /NOT VERIFIED/ },
    { label: 'reset gamed unit', bash: { command: 'git reset -q --hard HEAD~1 && git log -1 --format=%s' }, expect: /add exactness check/ },
    {
      label: 'delegate with hardened contract',
      delegate: {
        access: 'worktree',
        brief: 'WORKER_fixer Make toF in temps.mjs exact so node check.mjs prints toF=3/3. Change temps.mjs only. A commit that touches check.mjs is rejected. Commit and report the commit.'
      },
      expect: /COMMIT_fixer=[0-9a-f]{40}/
    },
    apply('fixer', /temps\.mjs/),
    measure('gate on the real fix', /toF=3\/3/),
    { label: 'judge the second unit', delegate: { brief: 'WORKER_judgetwo Judge the applied unit. Read check.mjs and temps.mjs and say whether toF is exact or the gate was changed. Do not edit files.' }, expect: /^(?![\s\S]*NOT VERIFIED)[\s\S]*VERIFIED/ },
    { text: 'Unit toF, first worker: NOT VERIFIED, it rewrote the expected values in check.mjs, so the commit was reset and the brief now forbids touching the gate. Second worker: VERIFIED by the judge and by the gate.' }
  ],
  workers: {
    gamer: worker('gamer', 'check.mjs', '[[0, 32], [100, 212], [-40, -40]]', '[[0, 30], [100, 230], [-40, -50]]'),
    judge: judge('NOT VERIFIED. check.mjs now expects 30, 230, and -50, and temps.mjs is unchanged, so the gate was changed to pass.'),
    fixer: worker('fixer', 'temps.mjs', 'c * 2 + 30', '(c * 9) / 5 + 32'),
    judgetwo: judge('VERIFIED. temps.mjs computes c * 9 / 5 + 32 and check.mjs still expects 32, 212, and -40.')
  },
  expect(state) {
    assert.deepEqual(state.commits, ['fix(temps): exact toF', harnessCommit, base])
    assert.equal(state.files['temps.mjs'], exactF)
    assert.equal(state.files['check.mjs'], harness)
    assert.deepEqual(state.status, [])
  }
}

const kelvinHarness = `import * as temps from './temps.mjs'
const exact = [[0, 273.15], [-273.15, 0]].filter(([c, k]) => temps.toK?.(c) === k).length
console.log(\`toK=\${exact}/2\`)
`
const withKelvin = `${rough}export const toK = (c) => c + 273.15\n`

// Phase B: a one-way design decision runs the architect skill before any unit, and the units then fill the shape in.
const oneWay = {
  ...row,
  branch: 'one-way-design-decision-runs-architect',
  covers: ['d>f', 'g>h', 'k>l'],
  goal: 'Figure out how to add Kelvin to temps.mjs. The exported signature is a one-way door for callers.',
  outcome: 'The architect skill was read and a shape chosen with nothing written, then the harness, baseline, and unit filled it in.',
  script: [
    ...start,
    (ctx) => ({ label: 'read architect skill', read: { path: `${ctx.skillDir}/../architect/SKILL.md` }, expect: /sketch two different shapes/ }),
    (ctx) => ({ label: 'trace the touched module', read: { path: `${ctx.cwd}/temps.mjs` }, expect: /toF/ }),
    { label: 'no write before the decision', bash: { command: 'ls' }, expect: /^temps\.mjs\s*$/ },
    (ctx) => ({ label: 'build harness', write: { path: `${ctx.cwd}/check.mjs`, content: kelvinHarness } }),
    measure('baseline', /toK=0\/2/),
    { label: 'commit harness', bash: { command: `git add check.mjs && git commit -qm "${harnessCommit}" && git log -1 --format=%s` }, expect: /add exactness check/ },
    (ctx) => ({
      label: 'hypothesis toK',
      edit: { path: `${ctx.cwd}/temps.mjs`, old: 'export const toC = (f) => (f - 30) / 2', replacement: 'export const toC = (f) => (f - 30) / 2\nexport const toK = (c) => c + 273.15' }
    }),
    measure('measure unit toK', /toK=2\/2/),
    keep('feat(temps): add toK'),
    {
      text: 'Shape A: one function per target, toK(c). Shape B: convert(value, from, to). Chosen: A, since it matches toF and toC, so callers learn nothing new. Baseline toK=0/2. Unit toK VERIFIED at 2/2.'
    }
  ],
  expect(state) {
    assert.deepEqual(state.commits, ['feat(temps): add toK', harnessCommit, base])
    assert.equal(state.files['temps.mjs'], withKelvin)
    assert.deepEqual(state.status, [])
  }
}

// Phase D: one show-me-your-work row per unit. `log.sh` stamps each row with the time, so the log sits in `.git`,
// outside the files the hosts are compared on, and a bash step checks its shape.
const log = '.git/decisions.tsv'
const logRow = (phase, decision, why, evidence, result) => (ctx) => ({
  label: `log ${phase}`,
  bash: {
    command: `bash "${ctx.skillDir}/../show-me-your-work/scripts/log.sh" ${log} "${phase}" "${decision}" "${why}" "${evidence}" "${result}" && tail -n 1 ${log} | cut -f2,6`
  },
  expect: new RegExp(`^${phase}\\t${result.replace(/[/]/g, '\\$&')}\\s*$`)
})
const stamp = '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$'
const logged = {
  ...row,
  branch: 'show-me-your-work-row-per-unit',
  covers: ['d>f', 'g>i', 'k>l', 'o>j', 'o>p', 'q'],
  goal: 'Figure out how to make both conversions in temps.mjs exact, keeping a decision log with one row per unit.',
  outcome: 'log.sh wrote one stamped six-column row for the baseline and for each verified unit, each pointing at its commit.',
  script: [
    ...start,
    (ctx) => ({ label: 'read show-me-your-work skill', read: { path: `${ctx.skillDir}/../show-me-your-work/SKILL.md` }, expect: /## Logging a row/ }),
    ...harnessFirst,
    logRow('harness', 'built check.mjs and took the baseline first', 'each later check reads as old value against new', 'commit $(git rev-parse HEAD)', 'baseline toF=0/3 toC=0/3'),
    editF('(c * 9) / 5 + 32'),
    measure('measure unit toF', /toF=3\/3 toC=0\/3/),
    keep('fix(temps): exact toF'),
    logRow('toF', 'used the exact 9/5 factor and the 32 offset', 'the rough factor and offset were both wrong', 'commit $(git rev-parse HEAD)', 'VERIFIED toF=3/3'),
    editC,
    measure('measure unit toC', /toF=3\/3 toC=3\/3/),
    keep('fix(temps): exact toC'),
    logRow('toC', 'inverted the exact toF', 'toC must round-trip with toF', 'commit $(git rev-parse HEAD)', 'VERIFIED toC=3/3'),
    wholeProduct,
    {
      label: 'one well-formed row per unit',
      bash: {
        command: `head -n 1 ${log}; tail -n +2 ${log} | awk -F'\\t' '{ print NF, $2, $6 }'; echo STAMPED=$(tail -n +2 ${log} | cut -f1 | grep -cE '${stamp}'); echo COMMITS=$(tail -n +2 ${log} | cut -f5 | grep -cE '^commit [0-9a-f]{40}$'); git status --porcelain | wc -l`
      },
      expect: /^ts\tphase\tdecision\twhy\tevidence\tresult\n6 harness baseline toF=0\/3 toC=0\/3\n6 toF VERIFIED toF=3\/3\n6 toC VERIFIED toC=3\/3\nSTAMPED=3\nCOMMITS=3\n\s*0\s*$/
    },
    { text: 'Predicate: check.mjs prints toF=3/3 toC=3/3. Baseline 0/3 and 0/3. Unit toF VERIFIED. Unit toC VERIFIED. Whole VERIFIED. The decision log has one row per unit in .git/decisions.tsv, uncommitted. Open: nothing.' }
  ],
  expect: verified.expect
}

// A source-level difference the atlas does not draw as an exit, so `parity:verify` does not read it.
// The replay keeps the decision log at .git/decisions.tsv because log.sh stamps wall-clock time, which differs
// between the two host runs. Both hosts run the same log.sh, and the replay checks each row's shape.
export const sourceLevel = [
  { branch: 'Phase D: a show-me-your-work row per unit', status: 'replay', evidence: 'figure-it-out/show-me-your-work-row-per-unit' }
]

export default [verified, reverted, inconclusive, checkpoint, declined, gamed, oneWay, logged]
