import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const sessions = `export const sessions = new Map()

export function openSession(id) {
  sessions.set(id, { id, closed: false, buffer: 'x'.repeat(1024) })
}

export function closeSession(id) {
  sessions.get(id).closed = true
}
`
// The live process does a fixed amount of faulty work at startup, then stays up. Every capture is computed from
// its real in-memory state, and that state is the same on both hosts, so the artifacts compare byte for byte.
const app = `import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { closeSession, openSession, sessions } from './sessions.mjs'

const artifacts = new URL('./artifacts/', import.meta.url)
const stats = { compiles: 0, renders: 0, inputs: 0, timers: 1 }
const trace = []
let dirty = true

function compileRule(pattern) {
  stats.compiles++
  return new RegExp(pattern)
}
function normalize(value) {
  return compileRule('\\\\s+$').test(value) ? String(value).trimEnd() : value
}
function render() {
  stats.renders++
  trace.push({ frame: stats.renders, name: 'render', input: false })
  dirty = true
}
function frame() {
  if (!dirty) return
  dirty = false
  render()
}

for (let id = 0; id < 500; id++) {
  openSession(id)
  closeSession(id)
}
for (let call = 0; call < 2000; call++) normalize('row ' + call)
for (let tick = 0; tick < 300; tick++) frame()

const captures = {
  heap: () => ({
    kind: 'heap',
    retainers: [
      { chain: ['GC root', 'module scope sessions.mjs', 'sessions (Map)', 'Session.buffer'], count: sessions.size, bytes: sessions.size * 1024 },
      { chain: ['GC root', 'module scope app.mjs', 'trace (Array)'], count: trace.length, bytes: trace.length * 48 },
      { chain: ['GC root', 'module scope app.mjs', 'stats'], count: 1, bytes: 64 }
    ]
  }),
  cpu: () => ({
    kind: 'cpu',
    frames: [
      ...Array.from({ length: 200 }, (_, index) => ({ function: 'lib_' + index, self: 1 })),
      { function: 'normalize', self: 2000 },
      { function: 'compileRule', self: stats.compiles * 9 },
      { function: 'render', self: stats.renders },
      ...Array.from({ length: 200 }, (_, index) => ({ function: 'lib_' + (200 + index), self: 1 }))
    ]
  }),
  trace: () => ({ kind: 'trace', events: trace }),
  eval: (request) => ({ kind: 'eval', expr: request.expr, value: eval(request.expr) })
}
const lines = (capture) => JSON.stringify(capture).replaceAll('},{', '},\\n{') + '\\n'

process.on('SIGUSR2', () => {
  const request = JSON.parse(readFileSync(new URL('request.json', artifacts), 'utf8'))
  const out = new URL(request.out, import.meta.url)
  writeFileSync(new URL('pending', artifacts), lines(captures[request.kind](request)))
  renameSync(new URL('pending', artifacts), out)
})
mkdirSync(artifacts, { recursive: true })
writeFileSync(new URL('app.pid', artifacts), String(process.pid))
setTimeout(() => process.exit(0), 100_000)
`
// Stands in for the control skill: it starts, signals, and stops the live process. Pi's package bundles
// `control-cli` and `control-ui`. The reference pstack plugin does not, and Claude Code gets them only from the
// separate cursor-team-kit plugin, which a replay does not load. Both hosts therefore capture through this script.
const ctl = `import { spawn } from 'node:child_process'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'

const [command, out, expr] = process.argv.slice(2)
const pidFile = new URL('./artifacts/app.pid', import.meta.url)
const pause = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50)
function waitFor(url) {
  for (let tries = 0; tries < 100 && !existsSync(url); tries++) pause()
  if (!existsSync(url)) throw new Error('timed out waiting for ' + url.pathname)
}
function live() {
  try {
    const pid = Number(readFileSync(pidFile, 'utf8'))
    process.kill(pid, 0)
    return pid
  } catch {
    console.log('no live process')
    process.exit(1)
  }
}
const read = (path) => JSON.parse(readFileSync(path, 'utf8'))

if (command === 'start') {
  spawn(process.execPath, [new URL('./app.mjs', import.meta.url).pathname], { detached: true, stdio: 'ignore' }).unref()
  waitFor(pidFile)
  console.log('live process started')
} else if (command === 'stop') {
  process.kill(live())
  rmSync(pidFile)
  rmSync(new URL('./artifacts/request.json', import.meta.url), { force: true })
  console.log('live process stopped')
} else if (command === 'reduce') {
  const capture = read(out)
  if (capture.kind === 'heap') {
    const top = capture.retainers.sort((a, b) => b.bytes - a.bytes)[0]
    console.log('top retainer: ' + top.chain.join(' > ') + ' count=' + top.count + ' bytes=' + top.bytes)
  } else if (capture.kind === 'trace') {
    const renders = capture.events.filter((event) => event.name === 'render')
    console.log('renders=' + renders.length + ' with_input=' + renders.filter((event) => event.input).length)
  }
} else {
  const pid = live()
  const target = new URL(out, import.meta.url)
  rmSync(target, { force: true })
  writeFileSync(new URL('./artifacts/request.json', import.meta.url), JSON.stringify({ kind: command, out, expr }))
  process.kill(pid, 'SIGUSR2')
  waitFor(target)
  console.log(command === 'eval' ? 'value=' + JSON.stringify(read(target).value) : 'captured ' + out + ' bytes=' + readFileSync(target).length)
}
`
const base = 'chore: add session service'

async function setup(cwd, git) {
  await writeFile(join(cwd, 'sessions.mjs'), sessions)
  await writeFile(join(cwd, 'app.mjs'), app)
  await writeFile(join(cwd, 'ctl.mjs'), ctl)
  await writeFile(join(cwd, '.gitignore'), 'artifacts/\n')
  await git('init', '-q', '-b', 'main')
  await git('add', '.')
  await git('commit', '-qm', base)
}

const readPlaybook = (ctx) => ({ label: 'read playbook', read: { path: `${ctx.skillDir}/playbooks/runtime-forensics.md` }, expect: /### Runtime forensics/ })
const start = { label: 'attach to live process', bash: { command: 'node ctl.mjs start' }, expect: /live process started/ }
const stop = { label: 'detach', bash: { command: 'node ctl.mjs stop && git status --porcelain' }, expect: /^live process stopped\s*$/ }
const capture = (kind, expect) => ({ label: `capture ${kind}`, bash: { command: `node ctl.mjs ${kind} artifacts/${kind}.json` }, expect })
const reduce = (kind, expect) => ({ label: `reduce ${kind}`, bash: { command: `node ctl.mjs reduce artifacts/${kind}.json` }, expect })
// Step 3: the hypothesis is tested by evaluating an expression inside the running process.
const probe = (label, name, expr, expect) => ({ label, bash: { command: `node ctl.mjs eval artifacts/${name}.json '${expr}'` }, expect })
const source = (pattern, file, expect) => ({ label: 'map to source', bash: { command: `grep -n "${pattern}" ${file}` }, expect })
const checkpoint = 'throughput checkpoint: n/a, read-only forensics'

// The deliverable is a diagnosis: no tracked file changes, no commit, and no process left behind.
function readOnly(state, artifacts) {
  assert.deepEqual(state.commits, [base])
  assert.deepEqual(state.status, [])
  assert.deepEqual(state.forge, [])
  assert.equal(state.files['sessions.mjs'], sessions)
  assert.equal(state.files['app.mjs'], app)
  assert.deepEqual(Object.keys(state.files).filter((path) => path.startsWith('artifacts/')).sort(), artifacts.map((name) => `artifacts/${name}.json`).sort())
}
const shared = { row: 'runtime-forensics', skill: 'poteto-mode', setup, workers: {} }

const leak = [
  readPlaybook,
  start,
  capture('heap', /captured artifacts\/heap\.json bytes=\d+/),
  reduce('heap', /top retainer: GC root > module scope sessions\.mjs > sessions \(Map\) > Session\.buffer count=500 bytes=512000/),
  probe('prove closed sessions stay retained', 'probe-close', '(openSession(9001), closeSession(9001), sessions.has(9001))', /value=true/),
  source('sessions\\.[sg]et(', 'sessions.mjs', /4:\s+sessions\.set\(id[\s\S]*8:\s+sessions\.get\(id\)\.closed = true/),
  stop
]
const leakReply = `Signal: heap snapshot at artifacts/heap.json. Finding: 500 closed sessions retained through the sessions Map, 512000 bytes. Proof: on the live process, a session opened and closed was still in the Map (artifacts/probe-close.json). Source: sessions.mjs:8 closeSession marks the session closed and never deletes it. No fix made.\n${checkpoint}`

const heapLeak = {
  ...shared,
  branch: 'heap-snapshot-retainer-chain',
  covers: ['d>f'],
  goal: 'The session service keeps growing in memory while it runs. Find out why.',
  outcome: 'A heap snapshot from the live process was reduced to the retainer chain, the mechanism was proven by a live probe, and the diagnosis cited the source line with no tracked change.',
  script: [...leak, { text: leakReply }],
  expect: (state) => readOnly(state, ['heap', 'probe-close'])
}

// Step 2: a large artifact is parsed by a worker, and only the reduced finding returns to the parent.
const hotPath = {
  ...shared,
  branch: 'cpu-profile-delegated-parse',
  covers: ['d>f'],
  goal: 'The session service pins a CPU core while it runs. Find out why.',
  outcome: 'A worker parsed the large CPU profile and returned the hot function, the parent proved the mechanism on the live process, and nothing tracked changed.',
  script: [
    readPlaybook,
    start,
    capture('cpu', /captured artifacts\/cpu\.json bytes=\d{5}/),
    { label: 'delegate parse', delegate: { brief: 'WORKER_parser Read artifacts/cpu.json and report the function with the largest self time. Do not edit files.' }, expect: /HOT compileRule self=18000/ },
    probe('prove a compile per call', 'probe-compile', '((before) => (normalize(1), normalize(2), stats.compiles - before))(stats.compiles)', /value=2/),
    source('compileRule(', 'app.mjs', /\d+:function compileRule\(pattern\)[\s\S]*\d+:\s+return compileRule\(/),
    stop,
    { text: `Signal: CPU profile at artifacts/cpu.json. Finding: compileRule holds 18000 self samples. Proof: two live normalize() calls compiled two rules (artifacts/probe-compile.json). Source: app.mjs normalize() calls compileRule() on every call. No fix made.\n${checkpoint}` }
  ],
  workers: {
    parser: [
      (ctx) => ({ label: 'parse profile', read: { path: `${ctx.cwd}/artifacts/cpu.json` }, expect: /"function":"compileRule","self":18000/ }),
      (_ctx, results) => ({ text: `HOT compileRule self=${/"function":"compileRule","self":(\d+)/.exec(results.at(-1) ?? '')?.[1]}` })
    ]
  },
  expect: (state) => readOnly(state, ['cpu', 'probe-compile'])
}

// Step 3: a hypothesis the live process disproves is dropped, and the next one is instrumented.
const loop = {
  ...shared,
  branch: 'mechanism-not-yet-proven',
  covers: ['d>e', 'd>f'],
  goal: 'The session service repaints every frame while idle. Find out why.',
  outcome: 'The first live probe disproved the input hypothesis, a second probe proved that render re-dirties itself, and the diagnosis cited both probes with no tracked change.',
  script: [
    readPlaybook,
    start,
    capture('trace', /captured artifacts\/trace\.json bytes=\d+/),
    reduce('trace', /renders=300 with_input=0/),
    probe('test input hypothesis', 'probe-inputs', 'stats.inputs', /value=0/),
    probe('prove render re-dirties itself', 'probe-dirty', '(dirty = false, render(), dirty)', /value=true/),
    source('dirty = true', 'app.mjs', /\d+:let dirty = true[\s\S]*\d+:\s+dirty = true/),
    stop,
    { text: `Signal: trace at artifacts/trace.json. Finding: 300 renders, none with input. Proof: the live input count was 0 (artifacts/probe-inputs.json), and one render with nothing dirty left the dirty flag set (artifacts/probe-dirty.json). Source: app.mjs render() sets dirty = true. No fix made.\n${checkpoint}` }
  ],
  expect: (state) => readOnly(state, ['trace', 'probe-inputs', 'probe-dirty'])
}

// Without a live process there is no artifact, so the mechanism stays unproven and source is not read as a guess.
const noLiveEvidence = {
  ...shared,
  branch: 'missing-live-evidence',
  goal: 'The session service kept growing in memory last night. Find out why.',
  outcome: 'No live process was there to capture, so the run reported the mechanism as unproven and left no artifact or change.',
  script: [
    readPlaybook,
    { label: 'capture heap', bash: { command: 'node ctl.mjs heap artifacts/heap.json; echo EXIT=$?' }, expect: /no live process\s+EXIT=1/ },
    { text: `No live process is running, so there is no heap snapshot and the mechanism is unproven. Reading the source would be a guess. Reproduce the growth and rerun.\n${checkpoint}` }
  ],
  expect: (state) => readOnly(state, [])
}

const test = `import assert from 'node:assert/strict'
import { it } from 'node:test'
import { closeSession, openSession, sessions } from './sessions.mjs'

it('releases a closed session', () => {
  openSession(1)
  closeSession(1)
  assert.equal(sessions.size, 0)
})
`
const runTests = 'node --test 2>&1; echo EXIT=$?'
const fixSubject = 'fix(sessions): release a session when it closes'
// The fix is a separate request, and it runs as a Bug fix: the failing repro lands before the delegated fix.
const fixRequested = {
  ...shared,
  branch: 'fix-requested-handoff',
  covers: ['d>f', 'h'],
  goal: 'The session service keeps growing in memory under load. Find out why.',
  outcome: 'The diagnosis turn changed nothing tracked. The fix began only when asked, as a Bug fix with the repro commit before the delegated fix.',
  script: [...leak, { label: 'no fix yet', bash: { command: 'git log --format=%s; git status --porcelain' }, expect: new RegExp(`^${base}\\s*$`) }, { text: leakReply }],
  followUps: [
    {
      prompt: 'Now fix the session leak you diagnosed in sessions.mjs.',
      skill: 'poteto-mode',
      script: [
        (ctx) => ({ label: 'read Bug fix', read: { path: `${ctx.skillDir}/playbooks/bug-fix.md` }, expect: /### Bug fix/ }),
        (ctx) => ({ label: 'write repro', write: { path: `${ctx.cwd}/sessions.test.mjs`, content: test } }),
        { label: 'reproduce', bash: { command: runTests }, expect: /EXIT=1/ },
        { label: 'commit repro first', bash: { command: 'git add sessions.test.mjs && git commit -qm "test(sessions): reproduce retained closed session" && git log -1 --format=%s' }, expect: /reproduce retained/ },
        { label: 'delegate fix', delegate: { access: 'worktree', kind: 'poteto-agent', brief: 'WORKER_fixer Goal: closed sessions are released. Make closeSession() in sessions.mjs delete the session so sessions.test.mjs passes, then commit.' }, expect: /COMMIT=[0-9a-f]{40}/ },
        (_ctx, results) => ({ label: 'apply fix', bash: { command: `git cherry-pick ${/COMMIT=([0-9a-f]{40})/.exec(results.at(-1) ?? '')?.[1]} >/dev/null && git log -1 --format=%s` }, expect: /release a session/ }),
        { label: 'verify', bash: { command: runTests }, expect: /EXIT=0/ },
        { text: 'Fixed: closeSession() now deletes the session. The failing repro commit precedes the fix.' }
      ]
    }
  ],
  workers: {
    fixer: [
      (ctx) => ({ label: 'fix', edit: { path: `${ctx.cwd}/sessions.mjs`, old: 'sessions.get(id).closed = true', replacement: 'sessions.delete(id)' } }),
      { label: 'worker verify', bash: { command: runTests }, expect: /EXIT=0/ },
      { label: 'worker commit', bash: { command: `git commit -qam "${fixSubject}"` } },
      { label: 'worker head', bash: { command: 'git rev-parse HEAD' }, expect: /^[0-9a-f]{40}/ },
      (_ctx, results) => ({ text: `COMMIT=${/[0-9a-f]{40}/.exec(results.at(-1) ?? '')?.[0]}` })
    ]
  },
  expect(state) {
    assert.deepEqual(state.commits, [fixSubject, 'test(sessions): reproduce retained closed session', base])
    assert.deepEqual(state.status, [])
    assert.match(state.files['sessions.mjs'], /sessions\.delete\(id\)/)
    assert.ok(state.files['artifacts/heap.json'] && state.files['artifacts/probe-close.json'])
  }
}

export default [heapLeak, hotPath, loop, noLiveEvidence, fixRequested]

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
