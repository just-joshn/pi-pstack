import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import { Value } from 'typebox/value'
import { afterEach, expect, test, vi } from 'vitest'

import { isRecord } from '../../src/lib/validation.ts'
import { registerWatchPr, watchPrParameters, type WatchPrOptions } from '../../src/internal/pr-watch.ts'
import { filteredEnv } from '../../src/internal/watch-process.ts'
import { checkedPayload } from './checked-payload.ts'
import { alive } from './process-fixtures.ts'
import { type Content, type Context, fakeHost, type Handler, readJson, toolCaller } from './watch-host.ts'

const FIXTURE = `const fs = require('node:fs')
const path = require('node:path')
const argv = process.argv.slice(2)
const flag = (name) => argv.find((arg) => arg.startsWith('--' + name + '='))?.split('=')[1]
const pr = Number(flag('pr'))
fs.writeFileSync(
  path.join(__dirname, 'call-' + pr + '.json'),
  JSON.stringify({ argv, env: {
    fixtureToken: process.env.GH_TOKEN === 'gh-test-token',
    modelKey: 'OPENAI_API_KEY' in process.env,
    noPrompt: process.env.GH_PROMPT_DISABLED === '1'
  }, pid: process.pid, cwd: process.cwd() })
)
const verdict = (fields) =>
  JSON.stringify({ schemaVersion: 1, sequence: 0, observedAt: 'now', mode: 'single', ...fields }) + '\\n'
const waiting = (pad = '') =>
  verdict({
    kind: 'WAITING',
    terminal: false,
    frontier: { owner: 'o', repo: 'r', number: pr },
    reason: { kind: 'pending-checks', pending: [{ name: 'ci' }, { name: 'lint' }] },
    pad
  })
const finish = (line, code) => {
  process.stdout.write(line)
  process.exitCode = code
}
const hang = () => setInterval(() => {}, 1000)
const finishWhenReleased = () => {
  process.stdout.write(waiting())
  const release = path.join(__dirname, 'release-' + pr)
  const timer = setInterval(() => {
    if (!fs.existsSync(release)) return
    clearInterval(timer)
    finish(verdict({ kind: 'READY', terminal: true, exitCode: 0 }), 0)
  }, 20)
}
const scenarios = {
  1: () => {
    process.stdout.write(waiting())
    finish(verdict({ kind: 'READY', terminal: true, exitCode: 0 }), 0)
  },
  2: () =>
    finish(verdict({ kind: 'BLOCKER', terminal: true, exitCode: 3, blocker: { kind: 'review-threads' } }), 3),
  3: () => {
    process.stdout.write(waiting())
    hang()
  },
  4: () => {
    process.stdout.write('not json\\n')
    hang()
  },
  5: () => {
    process.stderr.write('gh failed with ghp_abcdefghijklmnopqrstuvwxyz0123\\n')
    process.exitCode = 7
  },
  6: () => {
    process.stdout.write('x'.repeat(300000))
    hang()
  },
  7: () => finish(verdict({ kind: 'READY', terminal: true, exitCode: 0 }), 1),
  8: () => {
    process.on('SIGTERM', () => {})
    process.stdout.write(waiting())
    hang()
  },
  9: () =>
    finish(verdict({ kind: 'STATUS', terminal: true, exitCode: 0, reason: 'status-only', rows: [{}, {}] }), 0),
  10: () => finish('{"schemaVersion":1', 0),
  18: finishWhenReleased,
  19: () => {
    const timeout = flag('timeout')
    if (timeout === undefined) return hang()
    finish(verdict({ kind: 'TIMEOUT', terminal: true, exitCode: 5, deadlineSeconds: Number(timeout) }), 5)
  },
  16: () => {
    for (let i = 0; i < 40; i++) process.stdout.write(waiting('p'.repeat(100000)))
    finish(verdict({ kind: 'READY', terminal: true, exitCode: 0 }), 0)
  },
  17: () => {
    process.stdout.write(verdict({ kind: 'READY', terminal: true, exitCode: 0 }))
    finish(waiting(), 0)
  }
}
;(scenarios[pr] ?? scenarios[3])()
`

const scenario = {
  ready: 1,
  blocker: 2,
  hang: 3,
  garbage: 4,
  stderr: 5,
  oversized: 6,
  mismatch: 7,
  ignoresTerm: 8,
  statusOnly: 9,
  partial: 10,
  flood: 16,
  trailing: 17,
  released: 18,
  ownDeadline: 19
} as const
const DEFAULT_TIMEOUT_SECONDS = 1800
const MAX_WATCHES = 4
const FIRST_CAP_PR = 11
const capPrs = Array.from({ length: MAX_WATCHES }, (_, i) => FIRST_CAP_PR + i)
const overCapPr = FIRST_CAP_PR + MAX_WATCHES
const PERMISSION_BITS = 0o777
const PRIVATE_FILE_MODE = 0o600
const EVIDENCE_LIMIT = 2_097_152
const EVIDENCE_SLACK = 1024
const CONTINUATION_LIMIT = 800
const SECOND_STACK_PR = 3

const roots: string[] = []
const shutdowns: (() => Promise<unknown>)[] = []

afterEach(async () => {
  await Promise.all(shutdowns.splice(0).map((shutdown) => shutdown()))
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

interface HarnessOptions {
  ui?: boolean
  agentDir?: string
  wakeFails?: boolean
  mode?: Context['mode']
}

function captureNavigation(host: ExtensionAPI) {
  const handlers: Handler[] = []
  const pi = new Proxy(host, {
    get(target, key) {
      if (key !== 'on') return Reflect.get(target, key)
      return (name: string, handler: Handler) => {
        if (name === 'session_tree') handlers.push(handler)
        return Reflect.apply(target.on, target, [name, handler])
      }
    }
  })
  return { pi, navigate: () => Promise.all(handlers.map((handler) => Reflect.apply(handler, undefined, []))) }
}

async function harness(
  options: WatchPrOptions = {},
  { ui = true, agentDir, wakeFails = false, mode }: HarnessOptions = {}
) {
  const root = await mkdtemp(join(tmpdir(), 'pstack-watch-'))
  roots.push(root)
  const fixturePath = join(root, 'watch-pr.cjs')
  await writeFile(fixturePath, FIXTURE)
  const agent = agentDir ?? join(root, 'agent')
  vi.stubEnv('PI_CODING_AGENT_DIR', agent)

  const host = fakeHost(root, { ui, wakeFails })
  const { pi, navigate } = captureNavigation(host.pi)
  registerWatchPr(pi, { executable: process.execPath, executableArgs: [fixturePath], ...options })
  const tool = host.tools.get('pstack_watch_pr')
  assert(tool, 'pstack_watch_pr was not registered')
  shutdowns.push(host.shutdown)

  const call = toolCaller(tool, mode === undefined ? host.ctx : { ...host.ctx, mode })
  const run = async (params: object) => parse(await call(params).done)
  const calls = async (pr: number) => {
    const value: unknown = JSON.parse(await readFile(join(root, `call-${pr}.json`), 'utf8'))
    assert(isRecord(value) && Array.isArray(value.argv) && isRecord(value.env) && typeof value.pid === 'number')
    return { argv: value.argv, env: value.env, pid: value.pid, cwd: value.cwd }
  }
  const list = async () => {
    const text = (await call({ action: 'list' }).done).content[0]?.text
    assert(text !== undefined)
    const listed: unknown = JSON.parse(text)
    return listed
  }
  const evidenceDir = join(agent, 'pstack', 'sessions', 'session-1', 'watch-pr')
  const { entries, sent, statuses, wake, shutdown } = host
  return {
    root,
    call,
    run,
    calls,
    list,
    entries,
    sent,
    wake,
    statuses,
    shutdown,
    evidenceDir,
    navigate
  }
}

type Harness = Awaited<ReturnType<typeof harness>>
const release = (h: Harness, pr: number) => writeFile(join(h.root, `release-${pr}`), '')

async function finished(h: Harness, id: string) {
  await vi.waitFor(async () => {
    const running = await h.list()
    if (!Array.isArray(running) || running.length > 0) throw new Error('watch still running')
  })
  return parse(await h.call({ action: 'list', id }).done)
}

const reportSchema = Type.Object({
  id: Type.String(),
  outcome: Type.Optional(Type.String()),
  summary: Type.Optional(Type.String()),
  exitCode: Type.Optional(Type.Integer()),
  reason: Type.Optional(Type.String()),
  stderr: Type.Optional(Type.String()),
  evidence: Type.Optional(Type.String()),
  evidenceDropped: Type.Optional(Type.Integer()),
  evidenceError: Type.Optional(Type.String()),
  continuationError: Type.Optional(Type.String()),
  background: Type.Optional(Type.Boolean())
})

function parse(response: { content: Content; isError?: boolean }) {
  const text = response.content[0]?.text
  assert(text !== undefined)
  return { ...checkedPayload(reportSchema, JSON.parse(text)), isError: response.isError === true }
}

const ndjson = async (path: string) => (await readFile(path, 'utf8')).split('\n').filter(Boolean)

test('the schema rejects unsafe or unbounded watch requests before any process starts', () => {
  const valid = { pr: 7, mode: 'stack', owner: 'acme', repo: '.github', timeoutSeconds: 60 }
  expect(Value.Check(watchPrParameters, valid)).toBe(true)
  for (const bad of [
    { pr: 0 },
    { pr: 1.5 },
    { owner: '--help' },
    { owner: 'a/b' },
    { repo: '-x' },
    { repo: 'a b' },
    { mode: 'forever' },
    { stackPrs: [1, 1] },
    { stackPrs: Array.from({ length: 26 }, (_, i) => i + 1) },
    { timeoutSeconds: 14_401 },
    { intervalSeconds: 5 },
    { maxQueryErrors: 21 },
    { shell: 'rm -rf /' }
  ])
    expect(Value.Check(watchPrParameters, bad), JSON.stringify(bad)).toBe(false)
})

test('foreground watch streams verdict progress, shows native status, and keeps evidence', async () => {
  const h = await harness()
  vi.stubEnv('OPENAI_API_KEY', 'sk-do-not-leak')
  vi.stubEnv('GH_TOKEN', 'gh-test-token')
  const pending = h.call({ pr: 1, owner: 'acme', repo: 'widgets', intervalSeconds: 15, timeoutSeconds: 600 })
  const response = parse(await pending.done)

  expect(response.isError).toBe(false)
  expect(response.outcome).toBe('verdict')
  expect(response.exitCode).toBe(0)
  expect(response.summary).toBe('READY')
  expect(pending.updates).toStrictEqual(['starting', 'WAITING #1', 'READY'])

  const call = await h.calls(1)
  expect(call.argv).toStrictEqual(['--owner=acme', '--repo=widgets', '--pr=1', '--interval=15', '--timeout=600'])
  expect(call.cwd).toBeTypeOf('string')
  expect(call.env).toMatchObject({ fixtureToken: true, modelKey: false, noPrompt: true })

  expect(h.statuses.map(([, text]) => text)).toStrictEqual([
    'pr-watch 1: starting',
    'pr-watch 1: WAITING #1',
    'pr-watch 1: READY',
    undefined
  ])
  const files = await readdir(h.evidenceDir)
  const evidence = files.find((name) => name.endsWith('.ndjson'))
  const status = files.find((name) => name.endsWith('.status.json'))
  assert(evidence && status)
  expect(response.evidence).toBe(join(h.evidenceDir, evidence))
  expect((await ndjson(join(h.evidenceDir, evidence))).map((line) => JSON.parse(line).kind)).toStrictEqual([
    'WAITING',
    'READY'
  ])
  const saved = await readJson(join(h.evidenceDir, status))
  expect(saved).toMatchObject({ state: 'verdict', exitCode: 0, summary: 'READY', background: false })
  expect(saved.verdict).toBeUndefined()
})

test('a terminal blocker is a result, not a tool error, and parallel calls stay independent', async () => {
  const h = await harness()
  const [ready, blocked] = await Promise.all([h.run({ pr: 1 }), h.run({ pr: scenario.blocker })])
  expect(ready).toMatchObject({ outcome: 'verdict', exitCode: 0, isError: false })
  expect(blocked).toMatchObject({ outcome: 'verdict', exitCode: 3, summary: 'BLOCKER review-threads', isError: false })
  expect(ready.id).not.toBe(blocked.id)
  expect(h.statuses.at(-1)?.[1]).toBeUndefined()
})

test('status-only is a bounded foreground call that returns the one status table verdict', async () => {
  const h = await harness()
  const response = await h.run({ pr: scenario.statusOnly, statusOnly: true, timeoutSeconds: 14_400 })
  expect(response).toMatchObject({ outcome: 'verdict', exitCode: 0, summary: 'STATUS 2 PRs', isError: false })
  expect((await h.calls(scenario.statusOnly)).argv).toStrictEqual([`--pr=${scenario.statusOnly}`, '--status-only'])
})

test('stack options reach the original watcher as attached flags', async () => {
  const h = await harness()
  await h.run({
    pr: 1,
    mode: 'queued-stack',
    stackPrs: [scenario.ready, SECOND_STACK_PR],
    sweepIntervalSeconds: 90,
    maxQueryErrors: 3,
    allowDraft: true
  })
  expect((await h.calls(1)).argv).toStrictEqual([
    '--pr=1',
    '--queued-stack',
    '--stack-prs=1,3',
    '--sweep-interval=90',
    `--timeout=${DEFAULT_TIMEOUT_SECONDS}`,
    '--max-query-errors=3',
    '--allow-draft'
  ])
})

test('the default runtime cap reaches the watcher, so it ends with its own TIMEOUT verdict', async () => {
  const h = await harness()
  const response = await h.run({ pr: scenario.ownDeadline })
  expect(response).toMatchObject({ outcome: 'verdict', summary: 'TIMEOUT', exitCode: 5, isError: false })
  expect((await h.calls(scenario.ownDeadline)).argv).toStrictEqual([
    `--pr=${scenario.ownDeadline}`,
    `--timeout=${DEFAULT_TIMEOUT_SECONDS}`
  ])
})

test('print mode runs without touching the UI', async () => {
  const h = await harness({}, { ui: false })
  expect(await h.run({ pr: 1 })).toMatchObject({ outcome: 'verdict', exitCode: 0 })
  expect(h.statuses).toStrictEqual([])
})

test('invalid combinations fail before any process or evidence file exists', async () => {
  const h = await harness()
  await expect(h.call({ pr: 1, stackPrs: [1] }).done).rejects.toThrow('stackPrs requires mode queued-stack')
  await expect(h.call({ pr: 1, statusOnly: true, background: true }).done).rejects.toThrow(
    'statusOnly runs in the foreground'
  )
  await expect(h.call({ action: 'stop', id: 'watch-9' }).done).rejects.toThrow('No running PR watch watch-9')
  await expect(h.call({ action: 'stop' }).done).rejects.toThrow('Provide a PR watch id to stop.')
  expect((await readdir(h.root)).filter((name) => name.startsWith('call-'))).toStrictEqual([])
  await expect(readdir(h.evidenceDir)).rejects.toMatchObject({ code: 'ENOENT' })
})

test.each([
  [scenario.garbage, 'invalid watcher output: Invalid JSON in watcher verdict'],
  [scenario.oversized, 'oversized watcher output line'],
  [scenario.mismatch, 'watcher exited 1 after verdict 0'],
  [scenario.partial, 'incomplete verdict line'],
  [scenario.trailing, 'invalid watcher output: Output after the terminal verdict']
])('protocol violation in scenario %i fails and reaps the watcher', async (pr, reason) => {
  const h = await harness()
  const response = await h.run({ pr })
  expect(response).toMatchObject({ outcome: 'failed', reason, isError: true })
  expect(alive((await h.calls(pr)).pid)).toBe(false)
})

test('an exit without a terminal verdict reports redacted stderr', async () => {
  const h = await harness()
  const response = await h.run({ pr: scenario.stderr })
  expect(response).toMatchObject({
    outcome: 'failed',
    reason: 'watcher exited (7) without a terminal verdict',
    isError: true
  })
  expect(response.stderr).toBe('gh failed with [redacted]')
})

test('a missing executable and an unwritable evidence directory both end as failed results', async () => {
  const missing = await harness({ executable: '/nonexistent/watch-pr' })
  expect(await missing.run({ pr: 1 })).toMatchObject({ outcome: 'failed', isError: true })
  expect(missing.statuses.at(-1)?.[1]).toBeUndefined()

  const blocker = await mkdtemp(join(tmpdir(), 'pstack-watch-file-'))
  roots.push(blocker)
  await writeFile(join(blocker, 'file'), '')
  const unwritable = await harness({}, { agentDir: join(blocker, 'file', 'agent') })
  const response = await unwritable.run({ pr: 1 })
  expect(response).toMatchObject({ outcome: 'failed', isError: true })
  expect(response.evidenceError).toBeTypeOf('string')
  await expect(unwritable.calls(1)).rejects.toMatchObject({ code: 'ENOENT' })
})

test('foreground cancellation stops the watcher process, clears status and returns cancelled', async () => {
  const h = await harness()
  const controller = new AbortController()
  const pending = h.call({ pr: scenario.hang }, controller.signal)
  await pending.until(/WAITING/)
  const { pid } = await h.calls(scenario.hang)
  expect(alive(pid)).toBe(true)

  controller.abort()
  const response = parse(await pending.done)
  expect(response).toMatchObject({ outcome: 'cancelled', isError: true })
  expect(alive(pid)).toBe(false)
  expect(h.statuses.at(-1)?.[1]).toBeUndefined()
  expect(h.sent).toStrictEqual([])
  expect(await h.list()).toStrictEqual([])
})

if (process.platform !== 'win32')
  test('watcher evidence is readable only by its owner on POSIX', async () => {
    const h = await harness()
    const response = await h.run({ pr: scenario.ready })
    const evidence = join(h.evidenceDir, `${String(response.id)}.ndjson`)
    expect((await stat(evidence)).mode & PERMISSION_BITS).toBe(PRIVATE_FILE_MODE)
  })

test('a watcher that ignores SIGTERM is killed after the grace period', async () => {
  const h = await harness()
  const controller = new AbortController()
  const pending = h.call({ pr: scenario.ignoresTerm }, controller.signal)
  await pending.until(/WAITING/)
  const { pid } = await h.calls(scenario.ignoresTerm)
  controller.abort()
  expect(await pending.done).toMatchObject({ isError: true })
  expect(alive(pid)).toBe(false)
})

test('an already aborted call never starts a process', async () => {
  const h = await harness()
  const response = await h.call({ pr: scenario.hang }, AbortSignal.abort()).done
  expect(parse(response)).toMatchObject({ outcome: 'cancelled', isError: true })
  await expect(h.calls(scenario.hang)).rejects.toMatchObject({ code: 'ENOENT' })
})

test('the hard runtime cap stops a watcher that ignores its own deadline', async () => {
  const h = await harness({ deadlineGraceMs: 50 })
  const response = await h.run({ pr: scenario.hang, timeoutSeconds: 1 })
  expect(response).toMatchObject({ outcome: 'timeout', isError: true })
  expect((await h.calls(scenario.hang)).argv).toContain('--timeout=1')
  expect(alive((await h.calls(scenario.hang)).pid)).toBe(false)
})

test('evidence is capped but the terminal verdict is always kept', async () => {
  const h = await harness()
  const response = await h.run({ pr: scenario.flood })
  expect(response).toMatchObject({ outcome: 'verdict', exitCode: 0 })
  expect(response.evidenceDropped).toBeGreaterThan(0)
  const file = join(h.evidenceDir, `${String(response.id)}.ndjson`)
  const lines = await ndjson(file)
  expect(JSON.parse(lines.at(-1) ?? '{}')).toMatchObject({ kind: 'READY' })
  expect((await stat(file)).size).toBeLessThan(EVIDENCE_LIMIT + EVIDENCE_SLACK)
})

test('a background watch wakes the parent once with a bounded pointer to its evidence', async () => {
  const h = await harness()
  const started = parse(await h.call({ pr: 1, background: true }).done)
  expect(started).toMatchObject({ background: true, isError: false })
  const id = String(started.id)

  const { message, options } = await h.wake
  expect(options).toStrictEqual({ triggerTurn: true, deliverAs: 'followUp' })
  expect(message).toMatchObject({ customType: 'pstack-watch-pr', display: true })
  expect(String(message.content)).toContain(`PR watch ${id} finished: READY (exit 0)`)
  expect(String(message.content)).toContain(join(h.evidenceDir, `${id}.ndjson`))
  expect(String(message.content).length).toBeLessThanOrEqual(CONTINUATION_LIMIT)
  expect(await readJson(join(h.evidenceDir, `${id}.status.json`))).toMatchObject({ state: 'verdict', exitCode: 0 })
  expect(h.entries).toContainEqual(
    expect.objectContaining({
      customType: 'pstack.verdict',
      data: expect.objectContaining({
        source: 'watch-pr',
        id,
        forge: 'github',
        pr: 1,
        verdict: 'READY',
        exitCode: 0
      })
    })
  )
  expect(h.sent).toHaveLength(1)
})

test('a failed parent wake is recorded in the status file instead of thrown', async () => {
  const h = await harness({}, { wakeFails: true })
  const started = parse(await h.call({ pr: scenario.blocker, background: true }).done)
  await h.wake
  await vi.waitFor(async () =>
    expect(await readJson(join(h.evidenceDir, `${String(started.id)}.status.json`))).toMatchObject({
      state: 'verdict',
      exitCode: 3,
      continuationError: 'stale extension context'
    })
  )
})

test('list and stop cancel a running background watch without waking the parent', async () => {
  const h = await harness()
  const started = parse(await h.call({ pr: scenario.hang, background: true }).done)
  const id = String(started.id)
  expect(await h.list()).toMatchObject([{ id, mode: 'single', background: true }])

  await vi.waitFor(() => h.calls(scenario.hang))
  const { pid } = await h.calls(scenario.hang)
  const stopped = parse(await h.call({ action: 'stop', id }).done)
  expect(stopped).toMatchObject({ id, outcome: 'cancelled' })
  expect(alive(pid)).toBe(false)
  expect(h.sent).toStrictEqual([])
  expect(await h.list()).toStrictEqual([])
  expect(await readJson(join(h.evidenceDir, `${id}.status.json`))).toMatchObject({ state: 'cancelled' })
})

test('the concurrent watch cap holds and session shutdown reaps every watcher', async () => {
  const h = await harness()
  const prs = capPrs
  const ids = await Promise.all(prs.map(async (pr) => parse(await h.call({ pr, background: true }).done).id))
  await expect(h.call({ pr: overCapPr, background: true }).done).rejects.toThrow('At most 4 PR watches')
  await expect(h.call({ pr: overCapPr }).done).rejects.toThrow('At most 4 PR watches')
  const pids = await Promise.all(
    prs.map(async (pr) => {
      await vi.waitFor(() => h.calls(pr))
      return (await h.calls(pr)).pid
    })
  )
  expect(pids.every(alive)).toBe(true)

  await h.shutdown()
  expect(pids.some(alive)).toBe(false)
  expect(await h.list()).toStrictEqual([])
  await expect(h.call({ pr: 1 }).done).rejects.toThrow('The session has shut down')
  expect(h.sent).toStrictEqual([])
  for (const id of ids)
    expect(h.statuses.filter(([key]) => key === `pstack-watch-${String(id)}`).at(-1)?.[1]).toBeUndefined()
})

test('shutdown cancels a running foreground watch instead of leaving it pending', async () => {
  const h = await harness()
  const pending = h.call({ pr: scenario.hang })
  await pending.until(/WAITING/)
  await h.shutdown()
  expect(parse(await pending.done)).toMatchObject({ outcome: 'cancelled', isError: true })
})

const WAKE_OPTIONS = { triggerTurn: true, deliverAs: 'followUp' }
const TOKEN_BODY_LENGTH = 30
const SECRET_SEGMENT = `ghp_${'a'.repeat(TOKEN_BODY_LENGTH)}`

test.each(['print', 'json'] as const)(
  'a background watch is rejected in %s mode before any side effect, but the foreground still works',
  async (mode) => {
    const h = await harness({}, { ui: false, mode })
    await expect(h.call({ pr: scenario.ready, background: true }).done).rejects.toThrow(
      'background watches need a TUI or RPC session'
    )
    expect((await readdir(h.root)).filter((name) => name.startsWith('call-'))).toStrictEqual([])
    await expect(readdir(h.evidenceDir)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await h.list()).toStrictEqual([])
    expect([h.statuses, h.entries, h.sent]).toStrictEqual([[], [], []])
    expect(await h.run({ pr: scenario.ready })).toMatchObject({ outcome: 'verdict', exitCode: 0, isError: false })
  }
)

test('an RPC background watch wakes the parent and its result stays retrievable by id', async () => {
  const h = await harness({}, { mode: 'rpc' })
  const started = parse(await h.call({ pr: scenario.ready, background: true }).done)
  const { message, options } = await h.wake
  expect(options).toStrictEqual(WAKE_OPTIONS)
  expect(message.details).toMatchObject({ id: started.id, outcome: 'verdict', error: false })
  expect(await finished(h, String(started.id))).toMatchObject({
    id: started.id,
    outcome: 'verdict',
    exitCode: 0,
    isError: false
  })
  expect(h.sent).toHaveLength(1)
})

test('a failed background watch is delivered and retrieved as an error, not as a successful report', async () => {
  const h = await harness({}, { mode: 'rpc' })
  const started = parse(await h.call({ pr: scenario.stderr, background: true }).done)
  const { message } = await h.wake
  expect(message.details).toMatchObject({ id: started.id, outcome: 'failed', error: true })
  const retrieved = await finished(h, String(started.id))
  expect(retrieved).toMatchObject({ outcome: 'failed', isError: true, stderr: 'gh failed with [redacted]' })
  expect(String(message.content)).not.toContain('ghp_')
})

test('a terminal artifact write failure still records the verdict, wakes the parent and keeps the result', async () => {
  const h = await harness()
  const started = parse(await h.call({ pr: scenario.released, background: true }).done)
  const id = String(started.id)
  await vi.waitFor(() => h.calls(scenario.released))
  const status = join(h.evidenceDir, `${id}.status.json`)
  await rm(status)
  await mkdir(status)
  await release(h, scenario.released)

  const { message } = await h.wake
  expect(String(message.content)).toContain(`PR watch ${id} finished: READY (exit 0)`)
  expect(String(message.content)).toContain(`Artifacts incomplete`)
  expect(String(message.content)).toContain(`action list and id ${id}`)
  expect(String(message.content).length).toBeLessThanOrEqual(CONTINUATION_LIMIT)
  expect(h.entries).toContainEqual(
    expect.objectContaining({ customType: 'pstack.verdict', data: expect.objectContaining({ id, verdict: 'READY' }) })
  )
  const retrieved = await finished(h, id)
  expect(retrieved).toMatchObject({ outcome: 'verdict', exitCode: 0, isError: false })
  expect(retrieved.evidenceError).toBeTypeOf('string')
  expect(h.statuses.filter(([key]) => key === `pstack-watch-${id}`).at(-1)?.[1]).toBeUndefined()
})

test('a failed wake and a failed artifact write together leave the result retrievable and release the slot', async () => {
  const h = await harness({}, { wakeFails: true })
  const started = parse(await h.call({ pr: scenario.released, background: true }).done)
  const id = String(started.id)
  await vi.waitFor(() => h.calls(scenario.released))
  const status = join(h.evidenceDir, `${id}.status.json`)
  await rm(status)
  await mkdir(status)
  await release(h, scenario.released)

  await h.wake
  const retrieved = await finished(h, id)
  expect(retrieved).toMatchObject({
    outcome: 'verdict',
    exitCode: 0,
    isError: false,
    continuationError: 'stale extension context'
  })
  expect(retrieved.evidenceError).toBeTypeOf('string')
  expect(h.sent).toHaveLength(1)
  const next = parse(await h.call({ pr: scenario.ready }).done)
  expect(next).toMatchObject({ outcome: 'verdict' })
})

test('a wake that fails after the status write keeps the result retrievable', async () => {
  const h = await harness({}, { wakeFails: true })
  const started = parse(await h.call({ pr: scenario.blocker, background: true }).done)
  await h.wake
  expect(await finished(h, String(started.id))).toMatchObject({
    outcome: 'verdict',
    exitCode: 3,
    continuationError: 'stale extension context'
  })
})

test('an unwritable evidence directory still wakes the parent with the failure, redacted', async () => {
  const blocker = await mkdtemp(join(tmpdir(), 'pstack-watch-file-'))
  roots.push(blocker)
  const file = join(blocker, SECRET_SEGMENT)
  await writeFile(file, '')
  const h = await harness({}, { agentDir: file })
  const started = parse(await h.call({ pr: scenario.ready, background: true }).done)
  const { message } = await h.wake
  expect(message.details).toMatchObject({ id: started.id, outcome: 'failed', error: true })
  expect(String(message.content)).toContain(`PR watch ${started.id} finished: failed:`)
  const retrieved = await finished(h, String(started.id))
  expect(retrieved).toMatchObject({ outcome: 'failed', isError: true })
  expect(message.details).toMatchObject({ evidence: retrieved.evidence })
  for (const value of [retrieved.reason, retrieved.evidenceError, retrieved.evidence, message.content]) {
    expect(String(value)).toContain('[redacted]')
    expect(String(value)).not.toContain(SECRET_SEGMENT)
  }
})

test('branch navigation drops retained results and never wakes for a watch from the old branch', async () => {
  const h = await harness()
  const done = parse(await h.call({ pr: scenario.ready, background: true }).done)
  await h.wake
  expect(await finished(h, String(done.id))).toMatchObject({ outcome: 'verdict' })

  const pending = parse(await h.call({ pr: scenario.released, background: true }).done)
  await vi.waitFor(() => h.calls(scenario.released))
  await h.navigate()
  await release(h, scenario.released)

  await expect(h.call({ action: 'list', id: String(done.id) }).done).rejects.toThrow('No PR watch')
  await expect(h.call({ action: 'list', id: String(pending.id) }).done).rejects.toThrow('No PR watch')
  expect(h.sent).toHaveLength(1)
  expect(await h.list()).toStrictEqual([])
})

test('a stopped background watch is never woken for and reads back as cancelled', async () => {
  const h = await harness()
  const started = parse(await h.call({ pr: scenario.hang, background: true }).done)
  const id = String(started.id)
  await vi.waitFor(() => h.calls(scenario.hang))
  await h.call({ action: 'stop', id }).done
  expect(await finished(h, id)).toMatchObject({ outcome: 'cancelled', isError: true })
  expect(h.sent).toStrictEqual([])
  await expect(h.call({ action: 'stop', id }).done).rejects.toThrow('No running PR watch')
})

test('a foreground watch result belongs to the run that started it', async () => {
  let runId = 'first-run'
  const h = await harness({ currentRunId: () => runId })
  const pending = h.call({ pr: scenario.released })
  await vi.waitFor(() => h.calls(scenario.released))
  runId = 'replacement'
  await release(h, scenario.released)
  expect(await pending.done).toMatchObject({ details: { state: 'verdict', runId: 'first-run' }, isError: false })
})

test('retained background results are bounded', async () => {
  const h = await harness({}, { mode: 'rpc' })
  const ids: string[] = []
  for (let i = 0; i < 10; i++) {
    ids.push(String(parse(await h.call({ pr: scenario.ready, background: true }).done).id))
    await vi.waitFor(async () => assert.deepStrictEqual(await h.list(), []))
  }
  await expect(h.call({ action: 'list', id: ids[0] }).done).rejects.toThrow('No PR watch')
  expect(await finished(h, String(ids.at(-1)))).toMatchObject({ outcome: 'verdict' })
})

test('filteredEnv applies forced variables after allowlisted source values so source cannot override forced', () => {
  const env = filteredEnv(
    ['CUSTOM_VAR'],
    [
      ['LC_ALL', 'C'],
      ['CUSTOM_VAR', 'forced-value']
    ],
    Object.fromEntries([
      ['LC_ALL', 'en_US.UTF-8'],
      ['CUSTOM_VAR', 'source-value'],
      ['PATH', '/usr/bin'],
      ['UNRELATED_SECRET', 'nope']
    ])
  )
  expect(env).toStrictEqual(
    Object.fromEntries([
      ['PATH', '/usr/bin'],
      ['LC_ALL', 'C'],
      ['CUSTOM_VAR', 'forced-value']
    ])
  )
})
