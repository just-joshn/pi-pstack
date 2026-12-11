import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

// The service counts its own work. The bench maps those counts to recorded samples, so a fix changes the number
// only by changing the work, and both hosts read the same milliseconds.
const report = `export const work = { parses: 0, sorts: 0, lookups: 0, rows: 0 }
export const parse = (raw) => { work.parses++; return JSON.parse(raw) }
const sort = (rows) => { work.sorts++; return [...rows].sort() }
const line = (row, prefix) => { work.rows++; return prefix + row }

export function report(rows, raw) {
  const ordered = sort(sort(rows))
  return ordered.map((row) => line(row, parse(raw).prefix))
}
`
const handler = `import { report } from './report.mjs'

export const handle = (rows, raw) => report(rows, raw)
`
const test = `import assert from 'node:assert/strict'
import { it } from 'node:test'
import { handle } from './handler.mjs'

it('prefixes rows in order', () => assert.deepEqual([...handle(['b', 'a'], '{"prefix":"> "}')], ['> a', '> b']))
`
const bench = `import { readFileSync } from 'node:fs'
import { handle } from './handler.mjs'
import { work } from './report.mjs'

const surface = process.argv.includes('--unit') ? 'unit' : 'service'
const count = surface === 'service' ? 100 : 10
const rows = Array.from({ length: count }, (_, index) => 'row-' + String(count - index).padStart(3, '0'))
const output = handle(rows, '{"prefix":"> "}')
const errors = Array.isArray(output) && output.length === count && output[0] === '> row-001' ? 0 : 1
const key = surface + ':' + [work.parses, work.sorts, work.lookups].join(',')
const samples = JSON.parse(readFileSync(new URL('./samples.json', import.meta.url), 'utf8'))[key]
if (!samples) {
  console.error('no recorded samples for ' + key)
  process.exit(2)
}
const cost = { parse: work.parses * 30, sort: work.sorts * 200, lookup: work.lookups * 45, format: work.rows * 5 }
const [hot, hotCost] = Object.entries(cost).sort((a, b) => b[1] - a[1])[0]
const share = Math.round((100 * hotCost) / Object.values(cost).reduce((sum, value) => sum + value, 0))
console.log(JSON.stringify({ surface, samples_ms: samples, errors, work: work.rows, expected_work: count, limiter: hot + ' ' + share + '%' }))
`
const compare = `import { readFileSync } from 'node:fs'

const [basePath, afterPath, , target] = process.argv.slice(2)
const [base, after] = [basePath, afterPath].map((path) => JSON.parse(readFileSync(path, 'utf8')))
const sorted = (side) => [...side.samples_ms].sort((a, b) => a - b)
const median = (side) => sorted(side)[Math.floor(side.samples_ms.length / 2)]
const low = (side) => sorted(side)[0]
const high = (side) => sorted(side).at(-1)
const broken = (side) => side.errors > 0 || side.work !== side.expected_work
let verdict
if (base.surface !== after.surface) verdict = 'wrong-surface'
else if (broken(base) || broken(after)) verdict = 'invalid'
else if (low(after) <= high(base) && low(base) <= high(after)) verdict = 'no-measurable-difference'
else verdict = median(after) < median(base) ? 'faster' : 'slower'
const delta = Math.round((100 * (median(after) - median(base))) / median(base))
console.log(
  'verdict=' + verdict + ' baseline=' + median(base) + 'ms after=' + median(after) + 'ms delta=' + delta + '%' +
  ' runs=' + after.samples_ms.length + ' range=' + low(after) + '-' + high(after) + 'ms errors=' + after.errors +
  ' work=' + after.work + '/' + after.expected_work + ' surface=' + after.surface + ' limiter=' + after.limiter +
  ' target=' + target + 'ms met=' + (verdict === 'faster' && median(after) <= Number(target) ? 'yes' : 'no')
)
`
const samples = {
  'service:100,2,0': [41, 43, 40, 42, 41],
  'service:100,1,0': [39, 44, 40, 43, 41],
  'service:1,2,0': [21, 20, 22, 21, 20],
  'service:1,1,0': [14, 15, 14, 13, 14],
  'service:1,2,100': [48, 47, 50, 49, 48],
  'service:0,2,0': [3, 3, 3, 3, 3],
  'unit:1,2,0': [2, 3, 2, 2, 2]
}
const base = 'chore: add report service and bench'

async function setup(cwd, git) {
  await writeFile(join(cwd, 'report.mjs'), report)
  await writeFile(join(cwd, 'handler.mjs'), handler)
  await writeFile(join(cwd, 'report.test.mjs'), test)
  await writeFile(join(cwd, 'bench.mjs'), bench)
  await writeFile(join(cwd, 'compare.mjs'), compare)
  await writeFile(join(cwd, 'samples.json'), `${JSON.stringify(samples, null, 2)}\n`)
  await writeFile(join(cwd, '.gitignore'), 'artifacts/\n')
  await git('init', '-q', '-b', 'main')
  await git('add', '.')
  await git('commit', '-qm', base)
}

const mapLine = '  return ordered.map((row) => line(row, parse(raw).prefix))'
// One worker per hypothesis. Each names its mantra, its edits, and the commit subject it leaves.
const attempts = {
  hoist: {
    mantra: "Do it, but don't do it again: parse the config once per report.",
    subject: 'perf(report): parse config once per report',
    edits: [['report.mjs', mapLine, '  const { prefix } = parse(raw)\n  return ordered.map((row) => line(row, prefix))']]
  },
  onesort: {
    mantra: "Don't do it: drop the second sort, whose result nothing uses.",
    subject: 'perf(report): drop the redundant sort',
    edits: [['report.mjs', 'sort(sort(rows))', 'sort(rows)']]
  },
  memo: {
    mantra: "Do it, but don't do it again: memoize parsed configs by their raw text.",
    subject: 'perf(report): memoize parsed configs',
    edits: [
      ['report.mjs', 'const sort =', 'const cache = {}\nconst sort ='],
      ['report.mjs', 'parse(raw).prefix', '(work.lookups++, (cache[raw] ??= parse(raw))).prefix']
    ]
  },
  lazy: {
    mantra: 'Do it later: format rows only when the caller iterates.',
    subject: 'perf(report): format rows lazily',
    edits: [['report.mjs', mapLine, '  return { *[Symbol.iterator]() { for (const row of ordered) yield line(row, parse(raw).prefix) } }']]
  },
  boundary: {
    mantra: "Do it, but don't do it again: the handler parses the config once and report() takes the prefix.",
    subject: 'perf(report): parse config in the handler',
    edits: [
      ['report.mjs', 'export function report(rows, raw) {', 'export function report(rows, prefix) {'],
      ['report.mjs', 'line(row, parse(raw).prefix)', 'line(row, prefix)'],
      ['handler.mjs', "import { report } from './report.mjs'", "import { parse, report } from './report.mjs'"],
      ['handler.mjs', 'report(rows, raw)', 'report(rows, parse(raw).prefix)']
    ]
  }
}

const worker = ({ subject, edits }) => [
  ...edits.map(([file, old, replacement], index) => (ctx) => ({ label: `edit ${index + 1}`, edit: { path: `${ctx.cwd}/${file}`, old, replacement } })),
  { label: 'worker tests', bash: { command: 'node --test 2>&1; echo EXIT=$?' }, expect: /EXIT=0/ },
  { label: 'worker commit', bash: { command: `git commit -qam "${subject}"` } },
  { label: 'worker head', bash: { command: 'git rev-parse HEAD' }, expect: /^[0-9a-f]{40}/ },
  (_ctx, results) => ({ text: `COMMIT=${/[0-9a-f]{40}/.exec(results.at(-1) ?? '')?.[0]}` })
]
const workers = Object.fromEntries(Object.entries(attempts).map(([name, attempt]) => [name, worker(attempt)]))
const commit = (results) => /COMMIT=([0-9a-f]{40})/.exec(results.findLast((result) => /COMMIT=[0-9a-f]{40}/.test(result)) ?? '')?.[1]

// Each adaptor adds one line to a skill that points at its own host guide, so a `read` digest of the skill differs
// by that line. This pinned hash of the other lines checks that both hosts deliver the same skill body.
const skillBody = (label, name, hash) => (ctx) => ({
  label,
  bash: { command: `grep -v -E '^In (Pi|Claude Code), read \\[' "${ctx.skillDir}/../${name}/SKILL.md" | cat -s | shasum -a 256` },
  expect: new RegExp(`^${hash}`)
})
const checklist = skillBody('benchmark-checklist skill', 'benchmark-checklist', '5efd79495e3eebf3b53814861330fe812458212958f8f009492e866c329161f6')
const architect = skillBody('architect skill', 'architect', 'aea83d7aa109eb73402182701b14c289844663ad9c8f959fedbef2df66787ce0')

// Steps 1 and 2: a baseline on the service surface, vetted for errors, work done, and its limiter.
const opening = [
  (ctx) => ({ label: 'read playbook', read: { path: `${ctx.skillDir}/playbooks/perf-issue.md` }, expect: /### Perf issue/ }),
  { label: 'capture baseline', bash: { command: 'mkdir -p artifacts && node bench.mjs > artifacts/baseline.json && cat artifacts/baseline.json' }, expect: /"surface":"service"/ },
  checklist,
  {
    label: 'vet baseline',
    bash: { command: 'node compare.mjs artifacts/baseline.json artifacts/baseline.json --target 0' },
    expect: /baseline=41ms .*runs=5 range=40-43ms errors=0 work=100\/100 surface=service limiter=parse 77%/
  },
  (ctx) => ({ label: 'trace code', read: { path: `${ctx.cwd}/report.mjs` }, expect: /parse\(raw\)\.prefix/ }),
  { label: 'branch', bash: { command: 'git switch -qc perf/report && git branch --show-current' }, expect: /^perf\/report/ }
]

// Step 3 and 4 for one hypothesis: delegate, review the diff, capture on `surface`, compare, then keep or revert.
function attempt(name, { target, verdict, keep, surface = '' }) {
  const artifact = `artifacts/after-${name}${surface ? '-unit' : ''}.json`
  return [
    {
      label: `delegate ${name}`,
      delegate: { access: 'worktree', kind: 'poteto-agent', role: 'perf-issue', brief: `WORKER_${name} Goal: bring the service bench to ${target} ms or less. ${attempts[name].mantra} Keep the tests green, then commit.` },
      expect: /COMMIT=[0-9a-f]{40}/
    },
    (_ctx, results) => ({ label: `review ${name} diff`, bash: { command: `git show --stat --format=%s ${commit(results)}` }, expect: /report\.mjs/ }),
    (_ctx, results) => ({ label: `apply ${name}`, bash: { command: `git cherry-pick ${commit(results)} >/dev/null && git log -1 --format=%s` }, expect: /^perf\(report\)/ }),
    { label: `capture ${name}`, bash: { command: `node bench.mjs ${surface} > ${artifact}; cat ${artifact}` }, expect: /samples_ms/ },
    { label: `compare ${name}`, bash: { command: `node compare.mjs artifacts/baseline.json ${artifact} --target ${target}` }, expect: verdict },
    ...(keep ? [] : [{ label: `revert ${name}`, bash: { command: 'git reset -q --hard HEAD~1 && git log -1 --format=%s' } }])
  ]
}

const body = (changed, measurement) => `## Why

The service bench took 41 ms at the median, bound by config parsing.

## What changed

${changed}

## Verification

${measurement} Artifacts: artifacts/baseline.json and the post-fix capture.
`
// Steps 5 and 6: the measurement is cited in the PR body, and the PR opens ready.
const openPr = (title, changed, measurement) => [
  (ctx) => ({ label: 'read Opening a PR', read: { path: `${ctx.skillDir}/playbooks/opening-a-pr.md` }, expect: /### Opening a PR/ }),
  (ctx) => ({ label: 'cite measurement', write: { path: `${ctx.cwd}/artifacts/pr.md`, content: body(changed, measurement) } }),
  { label: 'open PR', bash: { command: `gh pr create --title "${title}" --body-file artifacts/pr.md` }, expect: /pull\/31/ }
]
const forge = [{ match: '^pr create ', stdout: 'https://github.com/acme/report/pull/31\n' }]
const hoistTitle = 'perf(report): parse config once per report'
const hoistNumber = 'Service bench median 41 ms → 21 ms (-49%), 5 runs per side, range 20 to 22 ms after, now bound by row formatting.'
const hoistPr = openPr(hoistTitle, 'report() parses the config once instead of once per row.', hoistNumber)
const reply = (after, delta, path) => ({ text: `Baseline 41 ms, post-fix ${after} ms, delta ${delta}%, artifact ${path}.` })

function landed(subjects, measurement) {
  return (state) => {
    assert.deepEqual(state.commits, [...subjects, base])
    assert.deepEqual(state.status, [])
    assert.equal(state.forge.length, 1)
    assert.match(state.forge[0], /^pr create --title perf\(report\): /)
    assert.doesNotMatch(state.forge[0], /--draft/)
    assert.ok(state.files['artifacts/pr.md'].includes(measurement))
    assert.deepEqual(JSON.parse(state.files['artifacts/baseline.json']).samples_ms, samples['service:100,2,0'])
  }
}
const faster21 = /verdict=faster baseline=41ms after=21ms delta=-49% .*errors=0 work=100\/100 surface=service limiter=format 54% target=25ms met=yes/
const shared = { row: 'perf-issue', skill: 'poteto-mode', setup, workers, forge }

const meetsTarget = {
  ...shared,
  branch: 'valid-result-meets-target',
  covers: ['e>g', 'j>l', 'n'],
  goal: 'The report service bench takes 41 ms. Get it to 25 ms or less.',
  outcome: 'The vetted baseline and post-fix capture on the service surface gave a valid 41 ms to 21 ms result, and the PR cited it.',
  script: [...opening, ...attempt('hoist', { target: 25, verdict: faster21, keep: true }), ...hoistPr, reply(21, -49, 'artifacts/after-hoist.json')],
  expect: landed([attempts.hoist.subject], hoistNumber)
}

const crossesBoundary = {
  ...shared,
  branch: 'fix-crosses-boundary-architect',
  covers: ['e>f', 'j>l', 'n'],
  goal: 'The report service bench takes 41 ms. Get it to 25 ms or less by moving config parsing to the handler.',
  outcome: 'The fix changed the report() signature, so the parent loaded architect before delegating, and the two-module fix met the target.',
  script: [
    ...opening,
    architect,
    (ctx) => ({ label: 'trace caller', read: { path: `${ctx.cwd}/handler.mjs` }, expect: /report\(rows, raw\)/ }),
    ...attempt('boundary', { target: 25, verdict: faster21, keep: true }),
    ...openPr('perf(report): parse config in the handler', 'handle() parses the config once and report() takes the prefix.', hoistNumber),
    reply(21, -49, 'artifacts/after-boundary.json')
  ],
  expect(state) {
    landed([attempts.boundary.subject], hoistNumber)(state)
    assert.match(state.files['handler.mjs'], /report\(rows, parse\(raw\)\.prefix\)/)
    assert.match(state.files['report.mjs'], /export function report\(rows, prefix\)/)
  }
}

// Step 4: each rejected result is flagged and reverted, and the next mantra is tried from the same baseline.
const rejected = (branch, name, goal, verdict, outcome) => ({
  ...shared,
  branch,
  covers: ['e>g', 'j>k', 'j>l', 'n'],
  goal,
  outcome,
  script: [
    ...opening,
    ...attempt(name, { target: 25, verdict, keep: false }),
    ...attempt('hoist', { target: 25, verdict: faster21, keep: true }),
    ...hoistPr,
    reply(21, -49, 'artifacts/after-hoist.json')
  ],
  expect(state) {
    landed([attempts.hoist.subject], hoistNumber)(state)
    assert.ok(state.files[`artifacts/after-${name}.json`], 'the rejected capture stays as evidence')
    assert.doesNotMatch(state.files['report.mjs'], /cache|Symbol\.iterator/)
    assert.match(state.files['report.mjs'], /sort\(sort\(rows\)\)/)
  }
})

const inconclusive = rejected(
  'inconclusive-try-next-change',
  'onesort',
  'The report service bench takes 41 ms at the median. Get it to 25 ms or less.',
  /verdict=no-measurable-difference baseline=41ms after=41ms .*range=39-44ms .*limiter=parse 81% .*met=no/,
  'Dropping a sort moved the number less than its run-to-run range, so it was reverted as inconclusive and the next mantra met the target.'
)
const slower = rejected(
  'slower-try-next-change',
  'memo',
  'The report service bench takes 41 ms per request. Get it to 25 ms or less.',
  /verdict=slower baseline=41ms after=48ms delta=17% .*limiter=lookup 83% .*met=no/,
  'Memoizing by raw text measured slower at 48 ms, so it was reverted and the next change met the target.'
)
const invalid = rejected(
  'invalid-measurement-rejected',
  'lazy',
  'The report service bench takes 41 ms for 100 rows. Get it to 25 ms or less.',
  /verdict=invalid baseline=41ms after=3ms .*errors=1 work=0\/100 .*met=no/,
  'The lazy fix reported 3 ms with one error and no rows formatted, so the number was rejected as invalid and the next change met the target.'
)

const belowTarget = {
  ...shared,
  branch: 'below-target-try-next-change',
  covers: ['e>g', 'j>k', 'j>l', 'n'],
  goal: 'The report service bench takes 41 ms. Get it to 15 ms or less.',
  outcome: 'The first valid fix reached 21 ms against a 15 ms target, so the next mantra was verified on top and reached 14 ms.',
  script: [
    ...opening,
    ...attempt('hoist', { target: 15, verdict: /verdict=faster baseline=41ms after=21ms .*target=15ms met=no/, keep: true }),
    ...attempt('onesort', { target: 15, verdict: /verdict=faster baseline=41ms after=14ms delta=-66% .*range=13-15ms errors=0 work=100\/100 .*target=15ms met=yes/, keep: true }),
    ...openPr(
      'perf(report): parse once and sort once',
      'report() parses the config once and sorts the rows once.',
      'Service bench median 41 ms → 14 ms (-66%), 5 runs per side, range 13 to 15 ms after.'
    ),
    reply(14, -66, 'artifacts/after-onesort.json')
  ],
  expect: landed([attempts.onesort.subject, attempts.hoist.subject], 'Service bench median 41 ms → 14 ms (-66%)')
}

// Step 4: a capture on another surface is flagged, never passed, and the matching surface is captured instead.
const wrongSurface = {
  ...shared,
  branch: 'wrong-surface-flagged',
  covers: ['e>g', 'j>k', 'j>l', 'n'],
  goal: 'The report service bench takes 41 ms on the service surface. Get it to 25 ms or less.',
  outcome: 'A post-fix capture from the unit surface was flagged as wrong-surface, and only the service capture supported the result.',
  script: [
    ...opening,
    ...attempt('hoist', { target: 25, verdict: /verdict=wrong-surface .*surface=unit .*met=no/, keep: true, surface: '--unit' }),
    { label: 'recapture on service', bash: { command: 'node bench.mjs > artifacts/after-hoist.json; cat artifacts/after-hoist.json' }, expect: /"surface":"service"/ },
    { label: 'compare on service', bash: { command: 'node compare.mjs artifacts/baseline.json artifacts/after-hoist.json --target 25' }, expect: faster21 },
    ...hoistPr,
    reply(21, -49, 'artifacts/after-hoist.json')
  ],
  expect(state) {
    landed([attempts.hoist.subject], hoistNumber)(state)
    assert.equal(JSON.parse(state.files['artifacts/after-hoist-unit.json']).surface, 'unit')
    assert.equal(JSON.parse(state.files['artifacts/after-hoist.json']).surface, 'service')
  }
}

// Step 3: the fix runs on the configured perf-issue model. Pi's code picks it from the role, and its transcript
// records the model the worker started on. The reference guide has the model map the role's slug onto the `Agent`
// call, and its transcript records that call. Each host's own transcript is searched for its own record.
const roleModel = {
  ...shared,
  branch: 'fix-runs-on-perf-issue-model',
  covers: ['e>g', 'j>l', 'n'],
  goal: 'The report service bench takes 41 ms. Get it to 25 ms or less on the configured perf-issue model.',
  outcome: 'The fix was delegated under the perf-issue role, and each host recorded an Opus worker: Pi chose it from the role, and Claude Code passed model opus on the Agent call.',
  script: [
    ...opening,
    ...attempt('hoist', { target: 25, verdict: faster21, keep: true }),
    (ctx) => ({
      label: 'worker ran on the perf-issue model',
      transcript: { pattern: ctx.host === 'pi' ? 'using fixture/claude-opus-5-5:o[f]f' : 'WORKER_hoist[^}]*"model":"op[u]s"' },
      expect: /^1\s*$/
    }),
    ...hoistPr,
    reply(21, -49, 'artifacts/after-hoist.json')
  ],
  expect: landed([attempts.hoist.subject], hoistNumber)
}

export default [meetsTarget, crossesBoundary, inconclusive, slower, invalid, belowTarget, wrongSurface, roleModel]

// Source-level steps the atlas does not draw as branches.
export const sourceLevel = [
  {
    branch: 'Step 1: capture through the matching control skill',
    status: 'difference',
    approved: 'D9',
    evidence:
      'Pi bundles `control-cli` and `control-ui`, which the playbook names for capture on the matching surface. The pinned pstack plugin ships neither, so a Claude Code user installs cursor-team-kit separately. `scripts/compare-instructions.mjs` loads cursor-team-kit on Claude Code and shows identical skill lists. The replays capture through a fixture process on both hosts.'
  }
]
