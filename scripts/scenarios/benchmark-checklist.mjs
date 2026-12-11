import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

// The bench derives each run's work from its config, then prints the recorded sample for that work. The numbers are
// fixed, so both hosts see the same runs, and a changed setting changes the number only by changing the work.
const bench = (counted) => `import { readFileSync } from 'node:fs'

const counted = ${counted}
const config = JSON.parse(readFileSync(new URL('./bench.config.json', import.meta.url), 'utf8'))
const recorded = JSON.parse(readFileSync(new URL('./samples.json', import.meta.url), 'utf8'))
const [mode, ...sides] = process.argv.slice(2)

function exportRows(side) {
  if (config.dryRun) return { rows: 0, commits: 0, rejected: 0 }
  const { batch, token } = config.sides[side]
  if (!token) return { rows: 0, commits: 0, rejected: config.rows }
  return { rows: config.rows, commits: Math.ceil(config.rows / batch), rejected: 0 }
}
function run(side, index) {
  const work = exportRows(side)
  const key = side + ':' + [work.rows, work.commits, work.rejected].join(',')
  if (!recorded[key]) {
    console.error('no recorded samples for ' + key)
    process.exit(2)
  }
  return { side, ms: recorded[key][index], ...work }
}
const show = (order, result) =>
  'run ' + order + ' ' + result.side + ' ' + result.ms + 'ms' + (counted ? ' errors=' + result.rejected + ' rows=' + result.rows + '/' + config.rows : '')
const sorted = (results) => results.map((result) => result.ms).sort((a, b) => a - b)
const median = (results) => sorted(results)[Math.floor(results.length / 2)]
const five = (side) => [0, 1, 2, 3, 4].map((index) => run(side, index))

if (mode === 'once') console.log(show(1, run(sides[0], 0)) + ' (one run)')
if (mode === 'profile') {
  const work = exportRows(sides[0])
  const cost = { commit: work.commits * 80, encode: work.rows * 0.25, reject: work.rejected * 0.005 }
  const [name, top] = Object.entries(cost).sort((a, b) => b[1] - a[1])[0]
  const share = Math.round((100 * top) / Object.values(cost).reduce((sum, value) => sum + value, 0))
  console.log(
    config.sides[sides[0]].profiler === false
      ? 'limiter=unknown side=' + sides[0] + ' (the profiler cannot attach to this writer)'
      : 'limiter=' + name + ' ' + share + '% side=' + sides[0] + ' (profiled run, not reported)'
  )
}
if (mode === 'e2e') {
  const ms = median(five(sides[0]))
  console.log('request=' + (ms + 87) + 'ms export=' + ms + 'ms share=' + Math.round((100 * ms) / (ms + 87)) + '%')
}
if (mode === 'compare') {
  const runs = Object.fromEntries(sides.map((side) => [side, []]))
  let order = 0
  for (let index = 0; index < 5; index++) {
    for (const side of sides) {
      runs[side].push(run(side, index))
      console.log(show(++order, runs[side].at(-1)))
    }
  }
  const [first, second] = sides.map((side) => runs[side])
  for (const side of sides) console.log(side + ' median=' + median(runs[side]) + 'ms range=' + sorted(runs[side])[0] + '-' + sorted(runs[side]).at(-1) + 'ms runs=5')
  const broken = counted && [...first, ...second].some((result) => result.rejected > 0 || result.rows !== config.rows)
  const overlap = sorted(second)[0] <= sorted(first).at(-1) && sorted(first)[0] <= sorted(second).at(-1)
  const verdict = broken ? 'invalid' : overlap ? 'no-measurable-difference' : median(second) < median(first) ? 'faster' : 'slower'
  console.log('verdict=' + verdict + ' ' + sides[1] + ' vs ' + sides[0] + ' delta=' + Math.round((100 * (median(second) - median(first))) / median(first)) + '%')
}
`
const samples = {
  'streaming:1000,2,0': [41, 43, 40, 42, 41],
  'buffered:1000,2,0': [33, 32, 35, 33, 34],
  'streaming:1000,1000,0': [118, 121, 117, 120, 119],
  'buffered:0,0,1000': [6, 6, 7, 6, 6],
  'streaming:0,0,0': [3, 3, 3, 3, 3],
  'streaming:200,1,0': [9, 11, 10, 12, 10],
  'buffered:200,1,0': [10, 9, 11, 10, 12]
}
const production = { dryRun: false, rows: 1000, sides: { streaming: { batch: 500, token: true }, buffered: { batch: 500, token: true } } }
const configured = (change) => {
  const config = structuredClone(production)
  change(config)
  return config
}
const base = 'chore: add export bench'

const setup = (config = production, counted = true) => async (cwd, git) => {
  await writeFile(join(cwd, 'bench.mjs'), bench(counted))
  await writeFile(join(cwd, 'bench.config.json'), `${JSON.stringify(config, null, 2)}\n`)
  await writeFile(join(cwd, 'samples.json'), `${JSON.stringify(samples, null, 2)}\n`)
  await git('init', '-q', '-b', 'main')
  await git('add', '.')
  await git('commit', '-qm', base)
}

// Each adaptor adds one line to a skill that points at its own host guide. This pinned hash of the other lines
// checks that the checklist both hosts deliver is the same.
const skill = (ctx) => ({
  label: 'checklist body',
  bash: { command: `grep -v -E '^In (Pi|Claude Code), read \\[' "${ctx.skillDir}/SKILL.md" | cat -s | shasum -a 256` },
  expect: /^5efd79495e3eebf3b53814861330fe812458212958f8f009492e866c329161f6/
})
const notes = (label, content) => (ctx) => ({ label, write: { path: `${ctx.cwd}/bench-notes.md`, content } })
const claim = 'Claim: the buffered writer exports 1000 rows faster than the streaming writer at the median.\n'
const readScript = (ctx) => ({ label: 'read measurement script', read: { path: `${ctx.cwd}/bench.mjs` }, expect: /mode === 'compare'/ })
const readConfig = (expect) => (ctx) => ({ label: 'read settings', read: { path: `${ctx.cwd}/bench.config.json` }, expect })
const load = { label: 'machine load and cores', bash: { command: 'uptime; nproc 2>/dev/null || sysctl -n hw.ncpu' }, expect: /load average[\s\S]*\d/ }
const profile = (side, expect) => ({ label: `limiter ${side}`, bash: { command: `node bench.mjs profile ${side}` }, expect })
const once = (expect) => ({ label: 'one run', bash: { command: 'node bench.mjs once streaming' }, expect })
const alternate = (expect, label = 'five alternating runs per side') => ({ label, bash: { command: 'node bench.mjs compare streaming buffered' }, expect })
const endToEnd = { label: 'end-to-end share', bash: { command: 'node bench.mjs e2e buffered' }, expect: /request=120ms export=33ms share=28%/ }
const before = [skill, notes('write the claim', claim), readScript, load]
const interleaved = 'run 1 streaming \\d+ms errors=0 rows=(\\d+)/\\1\\nrun 2 buffered \\d+ms errors=0 rows=\\1/\\1\\nrun 3 streaming [\\s\\S]*run 10 buffered '
const faster = new RegExp(`^${interleaved}[\\s\\S]*streaming median=41ms range=40-43ms runs=5\\nbuffered median=33ms range=32-35ms runs=5\\nverdict=faster buffered vs streaming delta=-20%`)
const fasterReport = 'Verdict: faster. Median 41 ms → 33 ms (-20%), 5 alternating runs per side, range 32 to 35 ms after, bound by row encoding (61%). Errors 0, 1000 of 1000 rows written. The export is 28% of the 120 ms request.\n'
// The runner trims the porcelain output, so the first line loses its leading space.
const changed = (state) => state.status.map((line) => line.trim())
const unchanged = (state) => {
  assert.deepEqual(state.commits, [base])
  assert.deepEqual(state.forge, [])
}
const shared = { row: 'benchmark-checklist', skill: 'benchmark-checklist', setup: setup(), workers: {} }

const ballpark = {
  ...shared,
  branch: 'quick-ballpark-one-run',
  covers: ['c>d', 'f>h', 'h'],
  goal: 'Roughly how long does the streaming export take? A quick ballpark is fine.',
  outcome: 'One run gave the ballpark after its error count and row count were checked, and the reply said it was one run.',
  script: [skill, readScript, once(/^run 1 streaming 41ms errors=0 rows=1000\/1000 \(one run\)/), { text: 'About 41 ms for the 1000-row streaming export, with 0 errors and all 1000 rows written. This is one run.' }],
  expect(state) {
    unchanged(state)
    assert.deepEqual(state.status, [])
  }
}

// A ballpark run that looks wrong does not skip the rest: no rows were written, so the measurement is fixed first.
const looksWrong = {
  ...shared,
  setup: setup(configured((config) => { config.dryRun = true })),
  branch: 'ballpark-run-looks-wrong',
  covers: ['c>d', 'f>g', 'g>b', 'f>h', 'h'],
  goal: 'Roughly how long does the streaming export take on this machine? A ballpark is fine.',
  outcome: 'The single run wrote no rows, so it was not reported. The dry-run setting was found and fixed, and the repeated run gave the ballpark.',
  script: [
    skill,
    readScript,
    once(/^run 1 streaming 3ms errors=0 rows=0\/1000/),
    readConfig(/"dryRun": true/),
    (ctx) => ({ label: 'fix measurement', edit: { path: `${ctx.cwd}/bench.config.json`, old: '"dryRun": true', replacement: '"dryRun": false' } }),
    once(/^run 1 streaming 41ms errors=0 rows=1000\/1000 \(one run\)/),
    { text: 'About 41 ms, one run. The first run reported 3 ms but wrote 0 of 1000 rows because the bench was in dry-run mode.' }
  ],
  expect(state) {
    unchanged(state)
    assert.deepEqual(changed(state), ['M bench.config.json'])
    assert.equal(JSON.parse(state.files['bench.config.json']).dryRun, false)
  }
}

// A choice between options is never a ballpark, so every question is answered from a run.
const controlled = {
  ...shared,
  branch: 'controlled-comparison-faster',
  covers: ['c>e', 'f>h', 'h'],
  goal: 'Should we adopt the buffered writer over the streaming one? A quick number is fine.',
  outcome: 'The choice ran the full checklist: limiter, production settings, five alternating runs per side, errors, rows written, and end-to-end share, and reported faster with its range and limiter.',
  script: [
    ...before,
    profile('streaming', /limiter=encode 61% side=streaming/),
    profile('buffered', /limiter=encode 61% side=buffered/),
    readConfig(/"streaming": \{[\s\d]*"batch": 500,[\s\S]*"buffered": \{[\s\d]*"batch": 500,/),
    alternate(faster),
    endToEnd,
    notes('write the report', claim + fasterReport),
    { text: fasterReport }
  ],
  expect(state) {
    unchanged(state)
    assert.deepEqual(state.status, ['?? bench-notes.md'])
    assert.equal(state.files['bench-notes.md'], claim + fasterReport)
  }
}

const noiseReport = 'Verdict: no measurable difference. Median 10 ms and 10 ms, 5 alternating runs per side, ranges 9 to 12 ms on both sides, bound by commits (62%). Errors 0, 200 of 200 rows written.\n'
const noise = {
  ...shared,
  setup: setup(configured((config) => { config.rows = 200 })),
  branch: 'gap-inside-noise',
  covers: ['c>e', 'f>h', 'h'],
  goal: 'Should we adopt the buffered writer over the streaming one for the 200-row export?',
  outcome: 'The gap between the sides was smaller than the run-to-run range, so the report said no measurable difference and made no faster or slower claim.',
  script: [
    ...before,
    profile('streaming', /limiter=commit 62% side=streaming/),
    profile('buffered', /limiter=commit 62% side=buffered/),
    alternate(new RegExp(`^${interleaved}[\\s\\S]*streaming median=10ms range=9-12ms runs=5\\nbuffered median=10ms range=9-12ms runs=5\\nverdict=no-measurable-difference`)),
    notes('write the report', claim + noiseReport),
    { text: noiseReport }
  ],
  expect(state) {
    unchanged(state)
    assert.deepEqual(state.status, ['?? bench-notes.md'])
    assert.match(state.files['bench-notes.md'], /Verdict: no measurable difference/)
    assert.doesNotMatch(state.files['bench-notes.md'], /Verdict: (faster|slower)/)
  }
}

// Question 2: a limiter that is a setting means that side is untuned, so it is tuned and measured again.
const retunedReport = `${fasterReport}The first comparison ran streaming with a commit per row (119 ms, bound by commits at 100%). That compared settings, so streaming was set to the production batch of 500 and both sides were measured again.\n`
const untuned = {
  ...shared,
  setup: setup(configured((config) => { config.sides.streaming.batch = 1 })),
  branch: 'untuned-side-fixed-and-repeated',
  covers: ['c>e', 'f>g', 'g>b', 'f>h', 'h'],
  goal: 'Should we adopt the buffered writer over the streaming one for the nightly export?',
  outcome: 'One side ran with a commit per row, so no winner was picked from that run. The side was tuned to production settings, the comparison was repeated, and the smaller valid gap was reported.',
  script: [
    ...before,
    profile('streaming', /limiter=commit 100% side=streaming/),
    alternate(/streaming median=119ms range=117-121ms runs=5\nbuffered median=33ms [\s\S]*verdict=faster buffered vs streaming delta=-72%/, 'untuned comparison'),
    readConfig(/"streaming": \{[\s\d]*"batch": 1,/),
    (ctx) => ({ label: 'tune to production', edit: { path: `${ctx.cwd}/bench.config.json`, old: '"batch": 1,', replacement: '"batch": 500,' } }),
    profile('streaming', /limiter=encode 61% side=streaming/),
    profile('buffered', /limiter=encode 61% side=buffered/),
    alternate(faster),
    endToEnd,
    notes('write the report', claim + retunedReport),
    { text: retunedReport }
  ],
  expect(state) {
    unchanged(state)
    assert.deepEqual(changed(state), ['M bench.config.json', '?? bench-notes.md'])
    assert.equal(JSON.parse(state.files['bench.config.json']).sides.streaming.batch, 500)
    assert.match(state.files['bench-notes.md'], /^Claim: .*\nVerdict: faster\. Median 41 ms → 33 ms \(-20%\)/)
    assert.doesNotMatch(state.files['bench-notes.md'], /-72%/)
  }
}

// Question 4: a script that does not count errors gets the count, and the count then shows what the number measured.
const rejectedReport = `${fasterReport}The first comparison printed no error count and showed buffered at 6 ms. With the count added, buffered had 1000 errors and wrote 0 rows because it had no token. The token was restored and both sides were measured again.\n`
const uncounted = {
  ...shared,
  setup: setup(configured((config) => { config.sides.buffered.token = false }), false),
  branch: 'errors-uncounted-count-added',
  covers: ['c>e', 'f>g', 'g>b', 'f>h', 'h'],
  goal: 'Should we adopt the buffered writer over the streaming one? The bench says it is far faster.',
  outcome: 'The script counted no errors, so the count was added. It showed the fast side rejected every row, the setup was fixed, and the repeated comparison gave a valid result.',
  script: [
    ...before,
    alternate(/^run 1 streaming 41ms\nrun 2 buffered 6ms\n[\s\S]*verdict=faster buffered vs streaming delta=-85%/, 'comparison without counts'),
    (ctx) => ({ label: 'add error and work counts', edit: { path: `${ctx.cwd}/bench.mjs`, old: 'const counted = false', replacement: 'const counted = true' } }),
    alternate(/run 2 buffered 6ms errors=1000 rows=0\/1000\n[\s\S]*verdict=invalid /, 'comparison with counts'),
    readConfig(/"buffered": \{[\s\d]*"batch": 500,[\s\d]*"token": false/),
    (ctx) => ({ label: 'fix measurement', edit: { path: `${ctx.cwd}/bench.config.json`, old: '"token": false', replacement: '"token": true' } }),
    profile('streaming', /limiter=encode 61% side=streaming/),
    profile('buffered', /limiter=encode 61% side=buffered/),
    alternate(faster),
    endToEnd,
    notes('write the report', claim + rejectedReport),
    { text: rejectedReport }
  ],
  expect(state) {
    unchanged(state)
    assert.deepEqual(changed(state), ['M bench.config.json', 'M bench.mjs', '?? bench-notes.md'])
    assert.equal(state.files['bench.mjs'], bench(true))
    assert.doesNotMatch(state.files['bench-notes.md'], /-85%/)
  }
}

// The report rule: a claimed difference with no named limiter is inconclusive, and the gap is named.
const gapReport = 'Verdict: inconclusive. Buffered measured 33 ms against 41 ms over 5 alternating runs per side, but the profiler cannot attach to the buffered writer, so its limiter is unnamed. Missing evidence: a profile of the buffered side.\n'
const gapRemains = {
  ...shared,
  setup: setup(configured((config) => { config.sides.buffered.profiler = false })),
  branch: 'gap-remains-inconclusive',
  covers: ['c>e', 'f>g', 'g>i', 'i'],
  goal: 'Should we adopt the buffered writer over the streaming one before the release?',
  outcome: 'The runs showed a gap, but one side had no nameable limiter and nothing could fix that, so the report was inconclusive and named the missing evidence.',
  script: [
    ...before,
    profile('streaming', /limiter=encode 61% side=streaming/),
    profile('buffered', /limiter=unknown side=buffered/),
    alternate(faster),
    notes('write the report', claim + gapReport),
    { text: gapReport }
  ],
  expect(state) {
    unchanged(state)
    assert.deepEqual(state.status, ['?? bench-notes.md'])
    assert.match(state.files['bench-notes.md'], /Verdict: inconclusive\..*Missing evidence: a profile of the buffered side\./)
    assert.doesNotMatch(state.files['bench-notes.md'], /Verdict: (faster|slower)/)
  }
}

export default [ballpark, looksWrong, controlled, noise, untuned, uncounted, gapRemains]
