import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

// The service counts its own work and the harness maps those counts to recorded samples. A change moves the metric
// only by changing the work, so the frozen harness prints the same milliseconds on both hosts.
const report = `export const work = { parses: 0, sorts: 0, lookups: 0, rows: 0 }
export const parse = (raw) => { work.parses++; return JSON.parse(raw) }
const sort = (rows) => { work.sorts++; return [...rows].sort() }
const line = (row, prefix) => { work.rows++; return prefix + row }

export function report(rows, raw) {
  const ordered = sort(sort(rows))

  return ordered.map((row) => line(row, parse(raw).prefix))
}
`
const test = `import assert from 'node:assert/strict'
import { it } from 'node:test'
import { report } from './report.mjs'

it('prefixes rows in order', () => assert.deepEqual(report(['b', 'a'], '{"prefix":"> "}'), ['> a', '> b']))
`
const harness = (targetRows) => `import { readFileSync } from 'node:fs'
import { report, work } from './report.mjs'

const sizes = { easy: 10, target: ${targetRows} }
const name = process.argv[2] ?? 'target'
const count = sizes[name]
const rows = Array.from({ length: count }, (_, index) => 'row-' + String(count - index).padStart(3, '0'))
const output = report(rows, '{"prefix":"> "}')
const errors = Array.isArray(output) && output.length === count && output[0] === '> row-001' ? 0 : 1
const key = count + ':' + [work.parses, work.sorts, work.lookups, work.rows].join(',')
const samples = JSON.parse(readFileSync(new URL('./samples.json', import.meta.url), 'utf8'))[key]
if (!samples) {
  console.error('no recorded samples for ' + key)
  process.exit(2)
}
console.log(JSON.stringify({ case: name, samples_ms: samples, errors, work: work.rows, expected_work: count }))
`
const verdict = `import { readFileSync } from 'node:fs'

const [before, after] = process.argv.slice(2, 4).map((path) => JSON.parse(readFileSync(path, 'utf8')))
const sorted = (side) => [...side.samples_ms].sort((a, b) => a - b)
const median = (side) => sorted(side)[Math.floor(side.samples_ms.length / 2)]
const low = (side) => sorted(side)[0]
const high = (side) => sorted(side).at(-1)
let verdict
if (after.errors > 0 || after.work !== after.expected_work) verdict = 'invalid'
else if (low(after) <= high(before) && low(before) <= high(after)) verdict = 'noise'
else verdict = median(after) < median(before) ? 'improved' : 'regressed'
const delta = Math.round((100 * (median(after) - median(before))) / median(before))
console.log(
  'verdict=' + verdict + ' before=' + median(before) + 'ms after=' + median(after) + 'ms delta=' + delta + '%' +
  ' runs=' + after.samples_ms.length + ' range=' + low(after) + '-' + high(after) + 'ms errors=' + after.errors +
  ' work=' + after.work + '/' + after.expected_work
)
`
const samples = {
  '10:10,2,0,10': [4, 5, 4, 4, 4],
  '100:100,2,0,100': [41, 43, 40, 42, 41],
  '100:1,2,100,100': [48, 47, 50, 49, 48],
  '100:1,2,0,100': [21, 20, 22, 21, 20],
  '100:1,1,0,100': [20, 22, 21, 19, 21],
  '100:1,2,0,0': [2, 2, 3, 2, 2]
}
const base = 'chore: add report service and frozen harness'
const header = 'id\thypothesis\tchange\tbefore\tafter\tdelta\ttests\tverdict\tnote\n'

const setup = (targetRows) => async (cwd, git) => {
  await writeFile(join(cwd, 'report.mjs'), report)
  await writeFile(join(cwd, 'report.test.mjs'), test)
  await writeFile(join(cwd, 'harness.mjs'), harness(targetRows))
  await writeFile(join(cwd, 'verdict.mjs'), verdict)
  await writeFile(join(cwd, 'samples.json'), `${JSON.stringify(samples, null, 2)}\n`)
  await writeFile(join(cwd, '.gitignore'), '.hill/\ndecision.tsv\n')
  await git('init', '-q', '-b', 'main')
  await git('add', '.')
  await git('commit', '-qm', base)
}

const mapLine = '  return ordered.map((row) => line(row, parse(raw).prefix))'
const hoistedLine = '  return ordered.map((row) => line(row, prefix))'
const loop = (value) => `  const out = new Array(ordered.length)\n  for (let index = 0; index < ordered.length; index++) out[index] = line(ordered[index], ${value})\n  return out`
// One worker per hypothesis. Each names a mechanism from the architecture, its edits, and its commit subject.
const attempts = {
  hoist: {
    hypothesis: 'parse the config once per report because parsing per row dominates the target case',
    subject: 'perf(report): parse config once per report',
    edits: [[mapLine, `  const { prefix } = parse(raw)\n${hoistedLine}`]]
  },
  onesort: {
    hypothesis: 'drop the second sort because its result equals the first',
    subject: 'refactor(report): drop the redundant sort',
    edits: [['sort(sort(rows))', 'sort(rows)']]
  },
  memo: {
    hypothesis: 'memoize parsed configs by raw text so repeated rows skip the parse',
    subject: 'perf(report): memoize parsed configs',
    edits: [['const sort =', 'const cache = {}\nconst sort ='], ['parse(raw).prefix', '(work.lookups++, (cache[raw] ??= parse(raw))).prefix']]
  },
  prealloc: {
    hypothesis: 'preallocate the output array so map does not grow it',
    subject: 'perf(report): preallocate the output rows',
    edits: [[mapLine, loop('parse(raw).prefix')]]
  },
  loop: {
    hypothesis: 'preallocate the output array so map does not grow it',
    subject: 'perf(report): preallocate the output rows',
    edits: [[hoistedLine, loop('prefix')]]
  },
  lazy: {
    hypothesis: 'format rows only when the caller iterates so the report returns at once',
    subject: 'perf(report): format rows lazily',
    edits: [[hoistedLine, '  return { *[Symbol.iterator]() { for (const row of ordered) yield line(row, prefix) } }']]
  }
}

const worker = (name) => [
  ...attempts[name].edits.map(([old, replacement], index) => (ctx) => ({ label: `edit ${index + 1}`, edit: { path: `${ctx.cwd}/report.mjs`, old, replacement } })),
  { label: 'worker commit', bash: { command: `git commit -qam "${attempts[name].subject}"` } },
  { label: 'worker head', bash: { command: 'git rev-parse HEAD' }, expect: /^[0-9a-f]{40}/ },
  (_ctx, results) => ({ text: `COMMIT=${/[0-9a-f]{40}/.exec(results.at(-1) ?? '')?.[0]} ${name}` })
]
// The reviewer reads the trail the parent kept and flags nothing, as the show-me-your-work review asks.
const reviewer = [
  (ctx) => ({ label: 'read trail', read: { path: `${ctx.cwd}/decision.tsv` }, expect: /^(\s*\d+\t)?id\thypothesis/ }),
  { text: 'TRAIL_REVIEWED No flags' }
]
const workers = { ...Object.fromEntries(Object.keys(attempts).map((name) => [name, worker(name)])), reviewer }
const commit = (results, name) => new RegExp(`COMMIT=([0-9a-f]{40}) ${name}`).exec(results.findLast((result) => result.includes(` ${name}`) && /COMMIT=/.test(result)) ?? '')?.[1]

// Each adaptor adds one line to a skill that points at its own host guide, so a `read` digest of the skill differs
// by that line. This pinned hash of the other lines checks that both hosts deliver the same skill body.
const skillBody = (label, name, hash) => (ctx) => ({
  label,
  bash: { command: `grep -v -E '^In (Pi|Claude Code), read \\[' "${ctx.skillDir}/../${name}/SKILL.md" | cat -s | shasum -a 256` },
  expect: new RegExp(`^${hash}`)
})
const checklist = skillBody('benchmark-checklist skill', 'benchmark-checklist', '5efd79495e3eebf3b53814861330fe812458212958f8f009492e866c329161f6')
const trail = skillBody('show-me-your-work skill', 'show-me-your-work', 'ec29326ac20515f2941198205bec615320a55b21659692e19650530dbf217bde')

const readPlaybook = (ctx) => ({ label: 'read playbook', read: { path: `${ctx.skillDir}/playbooks/hillclimb.md` }, expect: /### Hillclimb/ })
const traceTarget = (ctx) => ({ label: 'trace target', read: { path: `${ctx.cwd}/report.mjs` }, expect: /parse\(raw\)\.prefix/ })
const sensitivity = (expect) => ({ label: 'contrast workloads', bash: { command: 'node harness.mjs easy; node harness.mjs target' }, expect })
const separates = /"case":"easy","samples_ms":\[4,5,4,4,4\],"errors":0,"work":10[\s\S]*"case":"target","samples_ms":\[41,43,40,42,41\],"errors":0,"work":100/
// Step 2 and 3: the harness is vetted, the baseline and a green gate are recorded, and the log is opened.
const freeze = [
  checklist,
  {
    label: 'record baseline',
    bash: { command: 'mkdir -p .hill && node harness.mjs > .hill/baseline.json && cp .hill/baseline.json .hill/current.json && node verdict.mjs .hill/baseline.json .hill/current.json' },
    expect: /before=41ms after=41ms .*runs=5 range=40-43ms errors=0 work=100\/100/
  },
  { label: 'green gate', bash: { command: 'node --test >/dev/null 2>&1; echo GATE=$?' }, expect: /GATE=0/ },
  trail,
  { label: 'open decision log', bash: { command: `printf '${header.replaceAll('\t', '\\t').replaceAll('\n', '\\n')}' > decision.tsv && git status --porcelain && git switch -qc perf/report && git branch --show-current` }, expect: /^perf\/report/ }
]
const opening = [readPlaybook, traceTarget, sensitivity(separates), ...freeze]

// Ids carry a letter because the runner strips a leading number and tab from each line of a read, as Claude Code's
// line prefixes need, and a bare numeric id would be stripped on Pi too.
const row = (id, name, cells) => `${[`a${id}`, attempts[name].hypothesis, attempts[name].subject, ...cells].join('\\t').replaceAll('%', '%%')}\\n`
const delegateBrief = (name) => `WORKER_${name} Goal: lower the frozen harness median for the target case. One change only: ${attempts[name].hypothesis}. Edit report.mjs, then commit.`
// Step 5 after the hand-off: review, measure against the current accepted state, run the gate, then keep or revert.
function measure(id, name, { result, gate, cells, keep }) {
  return [
    (_ctx, results) => ({ label: `review ${name} diff`, bash: { command: `git show --stat --format=%s ${commit(results, name)}` }, expect: /report\.mjs/ }),
    (_ctx, results) => ({ label: `apply ${name}`, bash: { command: `git cherry-pick ${commit(results, name)} >/dev/null && git log -1 --format=%s` }, expect: /\(report\): / }),
    { label: `measure ${name}`, bash: { command: 'node harness.mjs > .hill/try.json; node verdict.mjs .hill/current.json .hill/try.json' }, expect: result },
    { label: `gate ${name}`, bash: { command: 'node --test >/dev/null 2>&1; echo GATE=$?' }, expect: new RegExp(`GATE=${gate}`) },
    keep
      ? { label: `keep ${name}`, bash: { command: `cp .hill/try.json .hill/current.json && printf '${row(id, name, cells)}' >> decision.tsv && git log -1 --format=%s` }, expect: /\(report\): / }
      : { label: `revert ${name}`, bash: { command: `git reset -q --hard HEAD~1 && printf '${row(id, name, cells)}' >> decision.tsv && git status --porcelain && git log -1 --format=%s` } }
  ]
}
const iteration = (id, name, outcome) => [
  { label: `read log before ${name}`, bash: { command: 'cat decision.tsv' }, expect: new RegExp(`^id\\thypothesis[\\s\\S]*${id > 1 ? `\\na${id - 1}\\t` : ''}`) },
  { label: `delegate ${name}`, delegate: { access: 'worktree', kind: 'poteto-agent', role: 'hillclimb', brief: delegateBrief(name) }, expect: new RegExp(`COMMIT=[0-9a-f]{40} ${name}`) },
  ...measure(id, name, outcome)
]
const predicate = (expect) => ({
  label: 'check predicate',
  bash: { command: 'echo attempts=$(($(wc -l < decision.tsv) - 1)); node verdict.mjs .hill/baseline.json .hill/current.json' },
  expect
})

const kept = {
  hoist: { result: /verdict=improved before=41ms after=21ms delta=-49% .*range=20-22ms errors=0 work=100\/100/, gate: 0, cells: [41, 21, '-49%', 'green', 'kept', 'past the 40-43 ms baseline range'], keep: true },
  onesort: { result: /verdict=noise before=21ms after=21ms delta=0% .*range=19-22ms errors=0 work=100\/100/, gate: 0, cells: [21, 21, '0%', 'green', 'kept', 'simplification that holds the number'], keep: true }
}
const reverted = {
  lazy: { result: /verdict=invalid before=21ms after=2ms .*errors=1 work=0\/100/, gate: 1, cells: [21, 2, '-90%', 'red', 'reverted', 'win that breaks behavior: no rows formatted'], keep: false },
  loop: { result: /verdict=noise before=21ms after=21ms delta=0% /, gate: 0, cells: [21, 21, '0%', 'green', 'reverted', 'inside noise and not simpler'], keep: false },
  prealloc: { result: /verdict=noise before=41ms after=41ms delta=0% /, gate: 0, cells: [41, 41, '0%', 'green', 'reverted', 'inside noise and not simpler'], keep: false },
  memo: { result: /verdict=regressed before=41ms after=48ms delta=17% /, gate: 0, cells: [41, 48, '+17%', 'green', 'reverted', 'cache lookups cost more than the parse'], keep: false }
}

const body = (fixes, number) => `## Why

The report takes 41 ms at the median on the 100-row target case.

## What changed

${fixes}

## Verification

${number} Regression gate green. Trail: decision.tsv.
`
// Step 8: the accepted commits are already stacked in landing order on the branch the PR opens from.
const openPr = (fixes, number) => [
  (ctx) => ({ label: 'read Opening a PR', read: { path: `${ctx.skillDir}/playbooks/opening-a-pr.md` }, expect: /### Opening a PR/ }),
  (ctx) => ({ label: 'cite metric', write: { path: `${ctx.cwd}/.hill/pr.md`, content: body(fixes, number) } }),
  { label: 'open PR', bash: { command: 'gh pr create --title "perf(report): cut the 100-row report median" --body-file .hill/pr.md' }, expect: /pull\/44/ }
]
const forge = [{ match: '^pr create ', stdout: 'https://github.com/acme/report/pull/44\n' }]
const number = 'Frozen harness median 41 ms → 21 ms (-49%), 5 runs per side, range 19 to 22 ms after.'
const rows = (state) => state.files['decision.tsv'].split('\n').filter(Boolean).slice(1).map((line) => line.split('\t'))
const verdicts = (state) => rows(state).map((cells) => `${cells[0]} ${cells[7]}`)
const frozen = (state) => assert.equal(state.files['harness.mjs'], harness(100), 'the harness stays frozen')
const shared = { row: 'hillclimb', skill: 'poteto-mode', setup: setup(100), workers, forge }

// A first attempt that reaches the target cannot end the run while the attempt floor is unmet.
const predicateMet = {
  ...shared,
  branch: 'predicate-met-after-attempt-floor',
  covers: ['c>e', 'i>j', 'i>k', 'l>m', 'm>f', 'l>n', 'o'],
  goal: 'Hillclimb the report harness median: at least 45% better than the 41 ms baseline and at least 3 iterations.',
  outcome: 'An early win was kept but did not end the run, a win that broke the gate was reverted, a simplification that held the number was kept, and the PR stacked both accepted commits.',
  script: [
    ...opening,
    ...iteration(1, 'hoist', kept.hoist),
    predicate(/attempts=1\n[\s\S]*delta=-49%/),
    ...iteration(2, 'lazy', reverted.lazy),
    ...iteration(3, 'onesort', kept.onesort),
    predicate(/attempts=3\n[\s\S]*before=41ms after=21ms delta=-49%/),
    { label: 'cross-model trail review', delegate: { brief: 'WORKER_reviewer Read decision.tsv and flag weak evidence or skipped checks. Do not redo the work.' }, expect: /TRAIL_REVIEWED No flags/ },
    ...openPr('- report() parses the config once per report.\n- report() sorts the rows once.', number),
    { text: 'Median 41 ms to 21 ms (-49%) against a 45% target. 3 iterations, 2 kept and 1 reverted. Log: decision.tsv. Next idea: batch row formatting.\n\nAttention\nreviewed by the swarm workers model\nNo flags' }
  ],
  expect(state) {
    assert.deepEqual(state.commits, [attempts.onesort.subject, attempts.hoist.subject, base])
    assert.deepEqual(verdicts(state), ['a1 kept', 'a2 reverted', 'a3 kept'])
    assert.equal(state.files['decision.tsv'].split('\n')[0], header.trimEnd())
    assert.deepEqual(JSON.parse(state.files['.hill/current.json']).samples_ms, samples['100:1,1,0,100'])
    assert.ok(state.files['.hill/pr.md'].includes(number))
    assert.equal(state.forge.length, 1)
    assert.deepEqual(state.status, [])
    frozen(state)
  }
}

// Step 1 and 2: a harness that cannot tell the cases apart is revised before anything is frozen or attempted.
const notSensitive = {
  ...shared,
  setup: setup(10),
  branch: 'harness-not-sensitive-revised',
  covers: ['c>d', 'c>e'],
  goal: 'Hillclimb the report harness median for the slow 100-row report: at least 45% better and at least 3 iterations.',
  outcome: 'The target case did not reproduce the complaint or separate from the easy case, so the workload was revised, shown to separate, and only then frozen with a baseline and a green gate.',
  script: [
    readPlaybook,
    traceTarget,
    sensitivity(/"case":"easy","samples_ms":\[4,5,4,4,4\][\s\S]*"case":"target","samples_ms":\[4,5,4,4,4\]/),
    (ctx) => ({ label: 'revise workload', edit: { path: `${ctx.cwd}/harness.mjs`, old: 'target: 10 }', replacement: 'target: 100 }' } }),
    sensitivity(separates),
    { label: 'freeze harness', bash: { command: 'git commit -qam "test(bench): measure the 100-row target case" && git log -1 --format=%s' }, expect: /100-row target case/ },
    ...freeze,
    { text: 'The harness now reproduces the 41 ms complaint and is frozen. Baseline 41 ms, gate green, no attempt made yet.' }
  ],
  expect(state) {
    assert.deepEqual(state.commits, ['test(bench): measure the 100-row target case', base])
    assert.equal(state.files['decision.tsv'], header)
    assert.deepEqual(JSON.parse(state.files['.hill/baseline.json']).samples_ms, samples['100:100,2,0,100'])
    assert.equal(state.files['report.mjs'], report)
    assert.deepEqual(state.forge, [])
    assert.deepEqual(state.status, [])
    frozen(state)
  }
}

// Step 6: two rejects in a row are a stall, so the next hypothesis comes from another category.
const plateau = {
  ...shared,
  branch: 'plateau-pivot',
  covers: ['c>e', 'i>j', 'i>k', 'l>m', 'm>f', 'l>n', 'o'],
  goal: 'Hillclimb the report harness median on the target case: at least 45% better than baseline and at least 3 iterations.',
  outcome: 'A noise result and a regression were each reverted in full, the stall prompted a re-read and a pivot, and the pivoted change met the predicate.',
  script: [
    ...opening,
    ...iteration(1, 'prealloc', reverted.prealloc),
    ...iteration(2, 'memo', reverted.memo),
    predicate(/attempts=2\n[\s\S]*delta=0%/),
    (ctx) => ({ label: 're-read source after stall', read: { path: `${ctx.cwd}/report.mjs` }, expect: /parse\(raw\)\.prefix/ }),
    ...iteration(3, 'hoist', kept.hoist),
    predicate(/attempts=3\n[\s\S]*delta=-49%/),
    ...openPr('- report() parses the config once per report.', 'Frozen harness median 41 ms → 21 ms (-49%), 5 runs per side, range 20 to 22 ms after.'),
    { text: 'Median 41 ms to 21 ms (-49%) against a 45% target. 3 iterations, 1 kept and 2 reverted. Log: decision.tsv.' }
  ],
  expect(state) {
    assert.deepEqual(state.commits, [attempts.hoist.subject, base])
    assert.deepEqual(verdicts(state), ['a1 reverted', 'a2 reverted', 'a3 kept'])
    assert.doesNotMatch(state.files['report.mjs'], /cache|new Array/)
    assert.equal(state.forge.length, 1)
    assert.deepEqual(state.status, [])
    frozen(state)
  }
}

// Step 7: with the predicate unmet and only marginal ideas left, the run stops and says so. The target stands.
const deadEnd = {
  ...shared,
  branch: 'dead-end-surfaced',
  covers: ['c>e', 'i>j', 'i>k', 'l>m', 'm>p', 'p'],
  goal: 'Hillclimb the report harness median: at least 80% better than the 41 ms baseline and at least 3 iterations.',
  outcome: 'The run kept one fix, reverted two, and stopped at 49% against an 80% target with no PR and the target unchanged.',
  script: [
    ...opening,
    ...iteration(1, 'hoist', kept.hoist),
    ...iteration(2, 'loop', reverted.loop),
    ...iteration(3, 'lazy', reverted.lazy),
    predicate(/attempts=3\n[\s\S]*before=41ms after=21ms delta=-49%/),
    { text: 'Stuck: median 41 ms to 21 ms (-49%) against an 80% target after 3 iterations, 1 kept and 2 reverted. The remaining ideas are marginal. The target is unchanged and no PR is open. Log: decision.tsv.' }
  ],
  expect(state) {
    assert.deepEqual(state.commits, [attempts.hoist.subject, base])
    assert.deepEqual(verdicts(state), ['a1 kept', 'a2 reverted', 'a3 reverted'])
    assert.deepEqual(state.forge, [])
    assert.deepEqual(state.status, [])
    frozen(state)
  }
}

// Step 5: independent hypotheses run in parallel, each in its own worktree, and are still measured one at a time.
const parallel = {
  ...shared,
  branch: 'parallel-independent-attempts',
  covers: ['c>e', 'i>j', 'l>n', 'o'],
  goal: 'Hillclimb the report harness median: at least 45% better than the 41 ms baseline and at least 2 iterations.',
  outcome: 'Two independent hypotheses ran in separate worktrees, and each was applied, measured, and logged on its own before the PR.',
  script: [
    ...opening,
    {
      label: 'fan out attempts',
      fanout: { workers: ['hoist', 'onesort'].map((name) => ({ access: 'worktree', kind: 'poteto-agent', role: 'hillclimb', brief: delegateBrief(name) })) },
      expect: /COMMIT=[0-9a-f]{40} hoist[\s\S]*COMMIT=[0-9a-f]{40} onesort|COMMIT=[0-9a-f]{40} onesort[\s\S]*COMMIT=[0-9a-f]{40} hoist/
    },
    ...measure(1, 'hoist', kept.hoist),
    ...measure(2, 'onesort', kept.onesort),
    predicate(/attempts=2\n[\s\S]*delta=-49%/),
    ...openPr('- report() parses the config once per report.\n- report() sorts the rows once.', number),
    { text: 'Median 41 ms to 21 ms (-49%) against a 45% target. 2 iterations, 2 kept. Log: decision.tsv.' }
  ],
  expect(state) {
    assert.deepEqual(state.commits, [attempts.onesort.subject, attempts.hoist.subject, base])
    assert.deepEqual(verdicts(state), ['a1 kept', 'a2 kept'])
    assert.equal(state.forge.length, 1)
    assert.deepEqual(state.status, [])
    frozen(state)
  }
}

// Step 5: an unattended run borrows only the wake from Autonomous run. Pi arms it with `pstack_loop_start`. The
// reference guide has no `/loop` row, so Claude Code makes no call and the run continues only while its turn lasts.
// The attempt runs on the configured hillclimb model, which each host's own transcript records.
const oneRange = 'Frozen harness median 41 ms → 21 ms (-49%), 5 runs per side, range 20 to 22 ms after.'
const unattended = {
  ...shared,
  branch: 'unattended-run-arms-wake',
  covers: ['c>e', 'i>j', 'l>n', 'o'],
  goal: 'Hillclimb the report harness median unattended overnight: at least 45% better than the 41 ms baseline and at least 1 iteration.',
  outcome: 'The unattended run read the wake mechanism, Pi armed a 10-minute wake on the stop predicate and Claude Code made no wake call, and the attempt ran on an Opus worker under the hillclimb role on both hosts.',
  script: [
    ...opening,
    (ctx) => ({ label: 'read wake mechanism', read: { path: `${ctx.skillDir}/playbooks/autonomous-run.md` }, expect: /### Autonomous run/ }),
    { label: 'arm wake', loop: { interval: '10m', condition: 'decision.tsv has at least 1 attempt and the median is at least 45% below the 41 ms baseline' } },
    (ctx, results) => ({
      label: 'wake armed on Pi, no call on Claude Code',
      bash: { command: `echo WAKE=${ctx.host !== 'pi' ? 'none' : results.some((result) => /heartbeat active every 600s/.test(result)) ? 'armed' : 'missing'}` },
      expect: /WAKE=(armed|none)/
    }),
    ...iteration(1, 'hoist', kept.hoist),
    (ctx) => ({
      label: 'attempt ran on the hillclimb model',
      transcript: { pattern: ctx.host === 'pi' ? 'using fixture/claude-opus-5-5:o[f]f' : 'WORKER_hoist[^}]*"model":"op[u]s"' },
      expect: /^1\s*$/
    }),
    predicate(/attempts=1\n[\s\S]*delta=-49%/),
    ...openPr('- report() parses the config once per report.', oneRange),
    { text: 'Median 41 ms to 21 ms (-49%) against a 45% target. 1 iteration, 1 kept. Log: decision.tsv. Next idea: drop the redundant sort.' }
  ],
  expect(state) {
    assert.deepEqual(state.commits, [attempts.hoist.subject, base])
    assert.deepEqual(verdicts(state), ['a1 kept'])
    assert.ok(state.files['.hill/pr.md'].includes(oneRange))
    assert.equal(state.forge.length, 1)
    assert.deepEqual(state.status, [])
    frozen(state)
  }
}

export default [predicateMet, notSensitive, plateau, deadEnd, parallel, unattended]

// Source-level steps the atlas does not draw as branches.
export const sourceLevel = [
  {
    branch: 'Step 5: borrow the Autonomous run wake for an unattended climb',
    status: 'difference',
    approved: 'D6',
    evidence:
      'Pi arms the in-session heartbeat with `pstack_loop_start` (`test/integration/agent-wakes.test.ts`). The reference guide has no `/loop` row, so the reference model drops the step and says so.'
  }
]
