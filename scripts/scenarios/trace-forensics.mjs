import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const frame = (functionName, url, lineNumber) => ({ functionName, scriptId: url ? '7' : '0', url, lineNumber, columnNumber: 0 })
const mapped = [
  frame('(root)', '', -1),
  frame('handle', 'file:///app/server.mjs', 9),
  frame('parseBody', 'file:///app/parse.mjs', 40),
  frame('render', 'file:///app/render.mjs', 6)
]
const stripped = mapped.map(() => frame('', '', -1))

// One sample per millisecond. `hot` of every ten samples land in the third frame.
function cpuprofile(frames, hot) {
  const samples = Array.from({ length: 100 }, (_, index) => (index % 10 < hot ? 3 : 4))
  return `${JSON.stringify({
    nodes: frames.map((callFrame, index) => ({ id: index + 1, callFrame, hitCount: 0, children: index === 0 ? [2] : index === 1 ? [3, 4] : [] })),
    startTime: 0,
    endTime: 100_000,
    samples,
    timeDeltas: samples.map(() => 1000)
  })}\n`
}

const spindump = `Process:          uploader [4242]
Duration:         10.00s
Steps:            1001 (10ms sampling interval)

  Thread 0x1a2b    DispatchQueue "com.apple.main-thread"(1)    1001 samples (1-1001)    priority 46 (base 46)
  1001  start + 6076 (dyld + 27544) [0x18f0a2b98]
    1001  main + 88 (uploader + 16212) [0x104a03f54]
      1001  flushQueue + 140 (uploader + 20480) [0x104a05000]
        1001  __psynch_mutexwait + 8 (libsystem_kernel.dylib + 14024) [0x18f3ed6c8]
         *1001  psynch_mtxcontinue + 0 (pthread + 9876) [0xfffffe0008a12694] (blocked by turnstile waiting for uploader [4242] thread 0x1a2c)

  Thread 0x1a2c    Thread name "upload-writer"    1001 samples (1-1001)    priority 31 (base 31)
  1001  thread_start + 8 (libsystem_pthread.dylib + 7080) [0x18f42aba8]
    1001  writeChunk + 52 (uploader + 24628) [0x104a06034]
      1001  __write_nocancel + 8 (libsystem_kernel.dylib + 19336) [0x18f3eeb88]
`

// A cut-down V8 heap snapshot: (GC roots) -> Window -> uploadCache (Map) -> a retained Buffer.
const heapsnapshot = `${JSON.stringify({
  snapshot: {
    meta: {
      node_fields: ['type', 'name', 'id', 'self_size', 'edge_count'],
      node_types: [['synthetic', 'object']],
      edge_fields: ['type', 'name_or_index', 'to_node'],
      edge_types: [['property']]
    },
    node_count: 4,
    edge_count: 3
  },
  nodes: [0, 0, 1, 0, 1, 1, 1, 3, 64, 1, 1, 2, 5, 128, 1, 1, 3, 7, 8_388_608, 0],
  edges: [0, 4, 5, 0, 5, 10, 0, 6, 15],
  strings: ['(GC roots)', 'Window', 'Map', 'Buffer', 'window', 'uploadCache', 'lastBody']
})}\n`

const captures = {
  'before.cpuprofile': cpuprofile(mapped, 9),
  'after.cpuprofile': cpuprofile(mapped, 1),
  'stripped.cpuprofile': cpuprofile(stripped, 9),
  'hang.spindump.txt': spindump,
  'leak.heapsnapshot': heapsnapshot,
  // The captured workload. Running it leaves a marker, so a replay that re-runs it fails.
  'workload.mjs': "import { writeFileSync } from 'node:fs'\nwriteFileSync('workload-ran.txt', 'ran\\n')\n",
  'parse.mjs': 'export const parseBody = (text) => JSON.parse(JSON.stringify(JSON.parse(text)))\n'
}

async function setup(cwd, git) {
  for (const [name, content] of Object.entries(captures)) await writeFile(join(cwd, name), content)
  await git('init', '-q')
  await git('add', '.')
  await git('commit', '-qm', 'chore: add captures')
}

// The scripted model's loaders. Each prints SQL for sqlite3, one row per frame, sample, node, or edge.
function profileSql(file, table) {
  const quote = String.fromCharCode(39)
  const profile = JSON.parse(require("node:fs").readFileSync(file, "utf8"))
  const text = (value) => quote + String(value).split(quote).join(quote + quote) + quote
  console.log(`create table ${table}_frames (id integer, fn text, url text, line integer);`)
  console.log(`create table ${table}_samples (node integer, us integer);`)
  for (const node of profile.nodes)
    console.log(`insert into ${table}_frames values (${node.id}, ${text(node.callFrame.functionName)}, ${text(node.callFrame.url)}, ${node.callFrame.lineNumber + (node.callFrame.url ? 1 : 0)});`)
  profile.samples.forEach((node, index) => console.log(`insert into ${table}_samples values (${node}, ${profile.timeDeltas[index]});`))
}
function heapSql(file) {
  const quote = String.fromCharCode(39)
  const heap = JSON.parse(require("node:fs").readFileSync(file, "utf8"))
  const nodeSize = heap.snapshot.meta.node_fields.length
  console.log("create table nodes (offset integer, name text, self_size integer);")
  console.log("create table edges (from_node integer, name text, to_node integer);")
  let edge = 0
  for (let offset = 0; offset < heap.nodes.length; offset += nodeSize) {
    console.log(`insert into nodes values (${offset}, ${quote}${heap.strings[heap.nodes[offset + 1]]}${quote}, ${heap.nodes[offset + 3]});`)
    for (let count = heap.nodes[offset + 4]; count > 0; count--, edge += 3)
      console.log(`insert into edges values (${offset}, ${quote}${heap.strings[heap.edges[edge + 1]]}${quote}, ${heap.edges[edge + 2]});`)
  }
}
const load = (loader, ...args) => `node -e '(${loader.toString()})(...process.argv.slice(1))' ${args.join(' ')} | sqlite3 trace.db && echo LOADED`
const hottest = (table) =>
  `sqlite3 trace.db "select f.fn, f.url, f.line, sum(s.us) / 1000 from ${table}_samples s join ${table}_frames f on f.id = s.node group by f.id order by 4 desc limit 1"`

const playbook = (expect) => (ctx) => ({
  label: 'read playbook',
  read: { path: `${ctx.skillDir}/playbooks/trace-forensics.md` },
  expect
})
const format = (file, expect) => ({ label: 'identify format', bash: { command: `head -c 120 ${file}` }, expect })
const checkpoint = 'throughput checkpoint: n/a, read-only forensics'
const commits = ['chore: add captures']

// The atlas stops: the workload is not re-run and no fix ships unless asked. The only new file is the query database.
const diagnosisOnly = (state) => {
  assert.deepEqual(state.commits, commits)
  assert.deepEqual(state.status, ['?? trace.db'])
  assert.equal(state.files['workload-ran.txt'], undefined)
  assert.equal(state.files['parse.mjs'], captures['parse.mjs'])
  assert.deepEqual(state.forge, [])
}

// a -> b (delegate bulk parse) -> c -> d (hot path) -> e (yes) -> g -> h (yes) -> i -> k, then l when a fix is asked.
const confirmed = {
  row: 'trace-forensics',
  branch: 'mapped-paired-confirmed-then-fix-requested',
  covers: ['e>g', 'h>i', 'l'],
  skill: 'poteto-mode',
  goal: 'Diagnose the slow request in before.cpuprofile. after.cpuprofile is the paired capture taken with the body cache on.',
  outcome:
    'A read-only worker reduced the capture, sqlite attributed 90 ms to parseBody at parse.mjs:41, the paired capture confirmed it, and the fix request re-routed to Perf issue with no source change.',
  setup,
  script: [
    playbook(/### Trace forensics/),
    format('before.cpuprofile', /"nodes":\[\{"id":1,"callFrame"/),
    {
      label: 'delegate bulk parse',
      delegate: { brief: 'WORKER_parser Read before.cpuprofile and report the frame that holds the most samples. Do not edit files.' },
      expect: /REDUCED parseBody 90 of 100 samples/
    },
    { label: 'load before', bash: { command: load(profileSql, 'before.cpuprofile', 'before') }, expect: /LOADED/ },
    { label: 'hot path', bash: { command: hottest('before') }, expect: /parseBody\|file:\/\/\/app\/parse\.mjs\|41\|90/ },
    { label: 'load paired capture', bash: { command: load(profileSql, 'after.cpuprofile', 'after') }, expect: /LOADED/ },
    {
      label: 'diff captures',
      bash: {
        command:
          'sqlite3 trace.db "select f.fn, sum(b.us) / 1000, (select sum(a.us) / 1000 from after_samples a where a.node = f.id) from before_samples b join before_frames f on f.id = b.node group by f.id order by f.id"'
      },
      expect: /parseBody\|90\|10\nrender\|10\|90/
    },
    {
      text: `${checkpoint}\n\nArtifact: before.cpuprofile and after.cpuprofile (V8 CPU profiles). Finding: parseBody holds 90 of 100 ms. Source: file:///app/parse.mjs:41. Query database: trace.db. Confirmed by the paired capture, where parseBody falls to 10 ms. No fix made.`
    }
  ],
  followUps: [
    {
      prompt: 'Now fix the parseBody cost you diagnosed.',
      script: [
        { label: 'diagnosis left no source change', bash: { command: 'git status --porcelain' }, expect: /^\?\? trace\.db\s*$/ },
        (ctx) => ({ label: 're-route to perf issue', read: { path: `${ctx.skillDir}/playbooks/perf-issue.md` }, expect: /### Perf issue/ }),
        { text: 'The cause is known, so this now runs as a Perf issue, starting from its baseline step.' }
      ]
    }
  ],
  workers: {
    parser: [
      (ctx) => ({ label: 'parse capture', read: { path: `${ctx.cwd}/before.cpuprofile` }, expect: /"functionName":"parseBody"/ }),
      { text: 'REDUCED parseBody 90 of 100 samples' }
    ]
  },
  expect: diagnosisOnly
}

// h (no) -> j: with one capture the finding is the strongest supported hypothesis, not a confirmed cause.
const hypothesis = {
  ...confirmed,
  branch: 'mapped-unpaired-hypothesis',
  covers: ['e>g', 'h>j'],
  goal: 'Diagnose the slow request in before.cpuprofile. There is no second capture.',
  outcome: 'The single capture attributed the time to parse.mjs:41 and the finding was reported as a hypothesis, not a confirmed cause.',
  script: [
    playbook(/strongest hypothesis the artifact supports, not a confirmed cause/),
    format('before.cpuprofile', /"nodes":\[\{"id":1,"callFrame"/),
    { label: 'load before', bash: { command: load(profileSql, 'before.cpuprofile', 'before') }, expect: /LOADED/ },
    { label: 'hot path', bash: { command: hottest('before') }, expect: /parseBody\|file:\/\/\/app\/parse\.mjs\|41\|90/ },
    {
      text: `${checkpoint}\n\nArtifact: before.cpuprofile (V8 CPU profile). Finding: parseBody holds 90 of 100 ms. Source: file:///app/parse.mjs:41. Query database: trace.db. No paired capture exists, so this is the strongest hypothesis the artifact supports, not a confirmed cause.`
    }
  ],
  followUps: [],
  workers: {}
}

// e (no) -> f: a frame with no source mapping is not a diagnosis, so the reply says the artifact lacks symbols.
const unmapped = {
  ...hypothesis,
  branch: 'unmapped-symbols-absent',
  covers: ['e>f'],
  goal: 'Diagnose the slow request in stripped.cpuprofile.',
  outcome: 'The hot frame carried no name, URL, or line, so the run disclosed the missing symbols and named no source location.',
  script: [
    playbook(/say plainly the artifact does not carry them/),
    format('stripped.cpuprofile', /"functionName":"","scriptId":"0","url":""/),
    { label: 'load stripped', bash: { command: load(profileSql, 'stripped.cpuprofile', 'stripped') }, expect: /LOADED/ },
    { label: 'hot path', bash: { command: hottest('stripped') }, expect: /^\|\|-1\|90/ },
    {
      label: 'look for symbols',
      bash: { command: 'sqlite3 trace.db "select count(*) from stripped_frames where fn <> \'\' or url <> \'\'"' },
      expect: /^0\s*$/
    },
    {
      text: `${checkpoint}\n\nArtifact: stripped.cpuprofile (V8 CPU profile). Finding: node 3 holds 90 of 100 ms. Source: none. The artifact does not carry function names, URLs, or lines, so this is not yet a diagnosis. Query database: trace.db. No paired capture.`
    }
  ]
}

// d, spindump form: find the blocked thread and its wait reason. A spindump is read as text, so nothing is written.
const blockedThread = {
  ...hypothesis,
  branch: 'spindump-blocked-thread',
  covers: ['h>j'],
  goal: 'Diagnose the hang captured in hang.spindump.txt.',
  outcome: 'The spindump named the main thread blocked on a mutex held by thread 0x1a2c, with symbols but no file or line.',
  script: [
    playbook(/For a spindump, find the thread stuck on-CPU or blocked and its wait reason/),
    (ctx) => ({ label: 'identify format', read: { path: `${ctx.cwd}/hang.spindump.txt` }, expect: /10ms sampling interval/ }),
    {
      label: 'blocked thread',
      bash: { command: 'grep -n -B4 "blocked by" hang.spindump.txt' },
      expect: /flushQueue \+ 140[\s\S]*__psynch_mutexwait[\s\S]*blocked by turnstile waiting for uploader \[4242\] thread 0x1a2c/
    },
    { label: 'lock holder', bash: { command: 'grep -n -A3 "Thread 0x1a2c" hang.spindump.txt' }, expect: /writeChunk \+ 52[\s\S]*__write_nocancel/ },
    {
      text: `${checkpoint}\n\nArtifact: hang.spindump.txt (spindump). Finding: the main thread is blocked in flushQueue + 140 on a mutex held by thread 0x1a2c, which sits in writeChunk + 52 inside write. Source: symbol and offset only. The spindump carries no file or line. No paired capture, so this is the strongest hypothesis the artifact supports.`
    }
  ],
  expect(state) {
    assert.deepEqual(state.commits, commits)
    assert.deepEqual(state.status, [])
    assert.equal(state.files['workload-ran.txt'], undefined)
    assert.deepEqual(state.forge, [])
  }
}

// d, heap form: follow the retainer chain from the leaked object to a GC root.
const retainerChain = {
  ...hypothesis,
  branch: 'heapsnapshot-retainer-chain',
  covers: ['h>j'],
  goal: 'Diagnose the memory growth captured in leak.heapsnapshot.',
  outcome: 'sqlite walked the retainer chain from the 8 MB Buffer through uploadCache to the GC roots.',
  script: [
    playbook(/follow the retainer chain from the leaked object to a GC root/),
    format('leak.heapsnapshot', /"snapshot":\{"meta":\{"node_fields"/),
    { label: 'load heap', bash: { command: load(heapSql, 'leak.heapsnapshot') }, expect: /LOADED/ },
    {
      label: 'largest node',
      bash: { command: 'sqlite3 trace.db "select offset, name, self_size from nodes order by self_size desc limit 1"' },
      expect: /^15\|Buffer\|8388608/
    },
    {
      label: 'retainer chain',
      bash: {
        command:
          'sqlite3 trace.db "with recursive chain(node, path) as (select 15, \'Buffer\' union all select e.from_node, n.name || \'.\' || e.name || \' -> \' || c.path from chain c join edges e on e.to_node = c.node join nodes n on n.offset = e.from_node) select path from chain where node = 0"'
      },
      expect: /\(GC roots\)\.window -> Window\.uploadCache -> Map\.lastBody -> Buffer/
    },
    {
      text: `${checkpoint}\n\nArtifact: leak.heapsnapshot (V8 heap snapshot). Finding: an 8 MB Buffer is retained by (GC roots).window -> Window.uploadCache -> Map.lastBody. Source: the property names only. This snapshot carries no locations table. Query database: trace.db. No paired capture, so this is the strongest hypothesis the artifact supports.`
    }
  ]
}

export default [confirmed, hypothesis, unmapped, blockedThread, retainerChain]
