import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Type } from 'typebox'
import { Value } from 'typebox/value'
import { afterEach, expect, test, vi } from 'vitest'

import { isRecord } from '../../src/lib/validation.ts'
import { registerWatchPr, type WatchPrOptions, watchPrParameters } from '../../src/internal/pr-watch.ts'
import { checkedPayload } from './checked-payload.ts'
import { FAKE_ORIGIN } from './fake-origin.ts'
import { alive } from './process-fixtures.ts'
import { type Content, fakeHost, readJson, toolCaller } from './watch-host.ts'

const scenario = {
  passes: 1,
  failing: 2,
  hang: 3,
  unauthenticated: 4,
  crashes: 5,
  noChecks: 6,
  hugeDescription: 7,
  statusFails: 8,
  pendingStatus: 9,
  flood: 10,
  secret: 11,
  headerOnly: 12,
  statusHangs: 13
} as const
const SECRET = 'not an Origin credential'
const CONTINUATION_LIMIT = 800
const EVIDENCE_LIMIT = 2_097_152
const EVIDENCE_SLACK = 4096
const STATUS_EVIDENCE_BOUND = 300_000
const STATUS_EXCERPT_LIMIT = 8400
const STATUS_DROPPED_LINE = 2000
const PERMISSION_BITS = 0o777
const PRIVATE_FILE_MODE = 0o600
const CHECKS_ARGV = (pr: number) => ['pr', 'checks', String(pr), '--watch', '--color=never']
const STATUS_ARGV = (pr: number) => ['pr', 'view', String(pr), '--checks', '--color=never']

const roots: string[] = []
const shutdowns: (() => Promise<unknown>)[] = []

afterEach(async () => {
  await Promise.all(shutdowns.splice(0).map((shutdown) => shutdown()))
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

interface Call {
  argv: string[]
  pid: number
  cwd: string
  env: Record<string, boolean>
}

async function harness(options: WatchPrOptions = {}, { ui = true }: { ui?: boolean } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'pstack-origin-'))
  roots.push(root)
  const script = join(root, 'origin.cjs')
  await writeFile(script, FAKE_ORIGIN)
  const agent = join(root, 'agent')
  vi.stubEnv('PI_CODING_AGENT_DIR', agent)

  const host = fakeHost(root, { ui, wakeFails: false })
  registerWatchPr(host.pi, { originExecutable: process.execPath, originExecutableArgs: [script], ...options })
  const tool = host.tools.get('pstack_watch_pr')
  assert(tool, 'pstack_watch_pr was not registered')
  shutdowns.push(host.shutdown)

  const call = toolCaller(tool, host.ctx)
  const run = async (params: object) => parse(await call(params).done)
  const calls = async () => {
    const text = await readFile(join(root, 'calls.ndjson'), 'utf8').catch(() => '')
    return text
      .split('\n')
      .filter(Boolean)
      .map((line): Call => {
        const value: unknown = JSON.parse(line)
        assert(isRecord(value) && Array.isArray(value.argv) && isRecord(value.env) && typeof value.pid === 'number')
        return { argv: value.argv, pid: value.pid, cwd: String(value.cwd), env: checkedEnv(value.env) }
      })
  }
  const evidenceDir = join(agent, 'pstack', 'sessions', 'session-1', 'watch-pr')
  return { root, call, run, calls, evidenceDir, ...host }
}

const envSchema = Type.Record(Type.String(), Type.Boolean())
const checkedEnv = (value: unknown) => checkedPayload(envSchema, value)

const reportSchema = Type.Object({
  id: Type.String(),
  forge: Type.String(),
  pr: Type.Optional(Type.Integer()),
  outcome: Type.String(),
  summary: Type.String(),
  evidence: Type.String(),
  exitCode: Type.Optional(Type.Integer()),
  reason: Type.Optional(Type.String()),
  stderr: Type.Optional(Type.String()),
  output: Type.Optional(Type.String()),
  snapshotError: Type.Optional(Type.String()),
  evidenceDropped: Type.Optional(Type.Integer()),
  background: Type.Optional(Type.Boolean())
})

const handleSchema = Type.Object({
  id: Type.String(),
  background: Type.Optional(Type.Boolean()),
  outcome: Type.Optional(Type.String())
})

function parse(response: { content: Content; isError?: boolean }) {
  const text = response.content[0]?.text
  assert(text !== undefined)
  return { ...checkedPayload(reportSchema, JSON.parse(text)), isError: response.isError === true }
}

function parseHandle(response: { content: Content; isError?: boolean }) {
  const text = response.content[0]?.text
  assert(text !== undefined)
  return { ...checkedPayload(handleSchema, JSON.parse(text)), isError: response.isError === true }
}

const origin = { forge: 'origin' } as const

test('the schema accepts the Origin forge and rejects any other', () => {
  expect(Value.Check(watchPrParameters, { forge: 'origin', pr: 1 })).toBe(true)
  expect(Value.Check(watchPrParameters, { forge: 'github', pr: 1 })).toBe(true)
  expect(Value.Check(watchPrParameters, { forge: 'gitlab', pr: 1 })).toBe(false)
})

async function foregroundWatch() {
  vi.stubEnv('CURSOR_API_KEY', SECRET)
  vi.stubEnv('OPENAI_API_KEY', 'sk-do-not-leak')
  vi.stubEnv('GH_TOKEN', 'gh-do-not-leak')
  const h = await harness()
  const pending = h.call({ ...origin, pr: scenario.passes, owner: 'acme', repo: 'widgets' })
  const response = parse(await pending.done)
  return { h, response, updates: pending.updates }
}

test('a foreground Origin watch streams check progress and reads the status once', async () => {
  const { h, response, updates } = await foregroundWatch()
  expect(response).toMatchObject({
    forge: 'origin',
    pr: 1,
    outcome: 'completed',
    exitCode: 0,
    summary: '2 checks, all passed',
    isError: false
  })
  expect(updates).toStrictEqual(['starting', '2 checks, 2 pending', '2 checks, 1 pending', '2 checks, all passed'])
  expect(h.statuses.map(([, text]) => text)).toStrictEqual([
    'pr-watch 1: starting',
    'pr-watch 1: 2 checks, 2 pending',
    'pr-watch 1: 2 checks, 1 pending',
    'pr-watch 1: 2 checks, all passed',
    undefined
  ])
})

test('the Origin CLI runs only its two reading subcommands, with a minimal environment', async () => {
  const { h } = await foregroundWatch()
  const seen = await h.calls()
  expect(seen.map((entry) => entry.argv)).toStrictEqual([
    [...CHECKS_ARGV(1), '--repo=acme/widgets'],
    [...STATUS_ARGV(1), '--repo=acme/widgets']
  ])
  expect(seen.map((entry) => entry.argv.slice(0, 2).join(' '))).toStrictEqual(['pr checks', 'pr view'])
  for (const entry of seen)
    expect(entry.env).toStrictEqual({
      cursorKey: true,
      modelKey: false,
      githubToken: false,
      nonInteractive: true,
      noColor: true,
      noUpdateNotice: true
    })
})

test('the watch keeps each distinct check frame once and the status text as evidence', async () => {
  const { h, response } = await foregroundWatch()
  const evidence = await readFile(response.evidence, 'utf8')
  expect(response.evidence).toBe(join(h.evidenceDir, `${response.id}.log`))
  expect(evidence.startsWith(`# origin ${CHECKS_ARGV(1).join(' ')} --repo=acme/widgets\n`)).toBe(true)
  expect(evidence.match(/Refreshing checks status/g)).toHaveLength(2)
  expect(evidence).toContain('# origin pr view 1 --checks --color=never --repo=acme/widgets\nWidget fix #1')
  expect(evidence.indexOf('build: completed (success)')).toBeLessThan(evidence.indexOf('# origin pr view'))
  expect(evidence).not.toContain('\u001b')
})

test('the model gets the status text without terminal control characters, and the status file omits it', async () => {
  const { h, response } = await foregroundWatch()
  expect(response.output).toContain('Widget fix #1')
  expect(response.output).toContain('Fixes the widget. red')
  expect(response.output).toContain('      - lint: completed (success) - https://ci.example/lint')
  expect(response.output).not.toContain('\u0007')
  expect(response.output).not.toContain('\u001b')

  const saved = await readJson(join(h.evidenceDir, `${response.id}.status.json`))
  expect(saved).toMatchObject({
    state: 'completed',
    forge: 'origin',
    pr: 1,
    exitCode: 0,
    summary: '2 checks, all passed',
    evidence: response.evidence
  })
  expect(saved.output).toBeUndefined()
})

test('checks that failed or were never reported are a completed result with the CLI exit code', async () => {
  const h = await harness()
  const failed = await h.run({ ...origin, pr: scenario.failing })
  expect(failed).toMatchObject({ outcome: 'completed', exitCode: 1, summary: '2 checks, 1 failed', isError: false })
  const none = await h.run({ ...origin, pr: scenario.noChecks })
  expect(none).toMatchObject({ outcome: 'completed', exitCode: 1, summary: 'no checks', isError: false })
  expect((await h.calls()).map((entry) => entry.argv[1])).toStrictEqual(['checks', 'view', 'checks', 'view'])
})

test('status-only reads the Origin status once and never starts the watch', async () => {
  const h = await harness()
  const response = await h.run({ ...origin, pr: scenario.pendingStatus, statusOnly: true, timeoutSeconds: 14_400 })
  expect(response).toMatchObject({
    outcome: 'completed',
    exitCode: 0,
    summary: 'status: 2 checks, 2 pending',
    isError: false
  })
  expect(response.output).toContain('Checks:')
  expect((await h.calls()).map((entry) => entry.argv)).toStrictEqual([STATUS_ARGV(scenario.pendingStatus)])
  expect(await readFile(response.evidence, 'utf8')).toContain('Meets approvals:     yes')
})

test('a long status keeps its start and its checks for the model and says what the bounded evidence lost', async () => {
  const h = await harness()
  const response = await h.run({ ...origin, pr: scenario.hugeDescription, statusOnly: true })
  expect(response.output?.length).toBeLessThanOrEqual(STATUS_EXCERPT_LIMIT)
  expect(response.output).toContain('Widget fix #7')
  expect(response.output).toContain('Meets approvals:     yes')
  const evidence = await readFile(response.evidence, 'utf8')
  expect(evidence).toContain('line 100 ')
  expect(evidence).toContain('Meets approvals:     yes')
  const lost = /\[\.\.\. (\d+) lines omitted \.\.\.\]/.exec(evidence)?.[1]
  assert(lost !== undefined, 'the evidence file should mark the lines it dropped')
  expect(evidence).not.toContain(`line ${STATUS_DROPPED_LINE} `)
  expect(response.output).toMatch(
    new RegExp(
      `\\[\\.\\.\\. \\d+ characters omitted; they are in the evidence file, which itself omits ${lost} lines of the CLI output \\.\\.\\.\\]`
    )
  )
  expect(response.output).not.toContain('full text')
  expect((await stat(response.evidence)).size).toBeLessThan(STATUS_EVIDENCE_BOUND)
})

test('evidence is capped for a long watch but the final frame and the status text are always kept', async () => {
  const h = await harness()
  const response = await h.run({ ...origin, pr: scenario.flood })
  expect(response).toMatchObject({ outcome: 'completed', exitCode: 0 })
  expect(response.evidenceDropped).toBeGreaterThan(0)
  const evidence = await readFile(response.evidence, 'utf8')
  expect((await stat(response.evidence)).size).toBeLessThan(EVIDENCE_LIMIT + EVIDENCE_SLACK)
  expect(evidence).toContain('    - build: completed (success) - https://ci.example/build\n')
  expect(evidence.trimEnd().endsWith('      - lint: completed (success) - https://ci.example/lint')).toBe(true)
})

test.each([
  [scenario.unauthenticated, 'origin exited (1) before the checks finished', 'Error: Not authenticated.'],
  [scenario.crashes, 'origin exited (1) before the checks finished', 'Error: fetch failed'],
  [scenario.headerOnly, 'origin exited (0) before the checks finished', '']
])('scenario %i is a failure, not a result, and skips the status read', async (pr, reason, stderr) => {
  const h = await harness()
  const response = await h.run({ ...origin, pr })
  expect(response).toMatchObject({ outcome: 'failed', reason, isError: true })
  expect(response.stderr ?? '').toContain(stderr)
  expect((await h.calls()).map((entry) => entry.argv[1])).toStrictEqual(['checks'])
  expect(response.output).toBeUndefined()
})

test('a status read that fails after a finished watch is reported without changing the watch result', async () => {
  const h = await harness()
  const response = await h.run({ ...origin, pr: scenario.statusFails })
  expect(response).toMatchObject({
    outcome: 'completed',
    exitCode: 0,
    snapshotError: 'origin exited (1): Error: server unavailable',
    isError: false
  })
  expect(response.output).toBeUndefined()

  const only = await h.run({ ...origin, pr: scenario.statusFails, statusOnly: true })
  expect(only).toMatchObject({ outcome: 'failed', reason: 'origin exited (1)', isError: true })
  expect(only.stderr).toBe('Error: server unavailable')
  expect(only.output).toBeUndefined()
})

test('a credential the CLI was given never reaches the result, the evidence or the progress', async () => {
  vi.stubEnv('CURSOR_API_KEY', SECRET)
  const h = await harness()
  const pending = h.call({ ...origin, pr: scenario.secret })
  const watched = parse(await pending.done)
  expect(watched).toMatchObject({ outcome: 'failed', stderr: 'Error: token [redacted] was rejected' })
  const status = await h.run({ ...origin, pr: scenario.secret, statusOnly: true })
  expect(status.output).toContain('token [redacted]')

  const everything = [
    ...pending.updates,
    JSON.stringify(watched),
    JSON.stringify(status),
    await readFile(watched.evidence, 'utf8'),
    await readFile(status.evidence, 'utf8'),
    ...h.statuses.map(([, text]) => text ?? '')
  ].join('\n')
  expect(everything).toContain('leak-[redacted]')
  expect(everything).not.toContain(SECRET)
})

test('a background Origin watch wakes the parent once with a bounded pointer to its evidence', async () => {
  const h = await harness()
  const started = parseHandle(
    await h.call({ ...origin, pr: scenario.failing, background: true, owner: 'acme', repo: 'widgets' }).done
  )
  expect(started).toMatchObject({ background: true, isError: false })
  const id = String(started.id)

  const { message, options } = await h.wake
  expect(options).toStrictEqual({ triggerTurn: true, deliverAs: 'followUp' })
  expect(message).toMatchObject({ customType: 'pstack-watch-pr', display: true })
  const content = String(message.content)
  expect(content).toContain(`PR watch ${id} finished: 2 checks, 1 failed (exit 1).`)
  expect(content).toContain(`The Origin output for #2 is in ${join(h.evidenceDir, `${id}.log`)}.`)
  expect(content).toContain('re-read live state with `origin pr view 2 --checks --repo=acme/widgets` before acting')
  expect(content.length).toBeLessThanOrEqual(CONTINUATION_LIMIT)
  expect(message.details).toMatchObject({ id, outcome: 'completed', exitCode: 1 })
  expect(await readJson(join(h.evidenceDir, `${id}.status.json`))).toMatchObject({
    state: 'completed',
    forge: 'origin',
    pr: 2,
    exitCode: 1
  })
  expect(h.sent).toHaveLength(1)
  expect((await h.calls()).map((entry) => entry.argv[1])).toStrictEqual(['checks', 'view'])
})

test('a failed background watch still wakes the parent and says that it failed', async () => {
  const h = await harness()
  const started = parseHandle(await h.call({ ...origin, pr: scenario.unauthenticated, background: true }).done)
  const { message } = await h.wake
  expect(String(message.content)).toContain(
    `PR watch ${started.id} finished: failed: origin exited (1) before the checks`
  )
  expect(String(message.content)).toContain('re-read live state with `origin pr view 4 --checks` before acting')
  expect(await readJson(join(h.evidenceDir, `${started.id}.status.json`))).toMatchObject({
    state: 'failed',
    stderr: expect.stringContaining('Not authenticated')
  })
})

test('list and stop cancel a running Origin watch without waking the parent', async () => {
  const h = await harness()
  const started = parseHandle(await h.call({ ...origin, pr: scenario.hang, background: true }).done)
  const id = String(started.id)
  await vi.waitFor(async () => expect(await h.calls()).toHaveLength(1))
  const listed: unknown = JSON.parse((await h.call({ action: 'list' }).done).content[0]?.text ?? '[]')
  expect(listed).toMatchObject([{ id, forge: 'origin', mode: 'single', background: true }])

  const [{ pid } = { pid: 0 }] = await h.calls()
  const stopped = parseHandle(await h.call({ action: 'stop', id }).done)
  expect(stopped).toMatchObject({ id, outcome: 'cancelled' })
  expect(alive(pid)).toBe(false)
  expect(h.sent).toStrictEqual([])
  expect((await h.calls()).map((entry) => entry.argv[1])).toStrictEqual(['checks'])
  expect(await readJson(join(h.evidenceDir, `${id}.status.json`))).toMatchObject({ state: 'cancelled' })
})

test('foreground cancellation and session shutdown stop the Origin process', async () => {
  const h = await harness()
  const controller = new AbortController()
  const pending = h.call({ ...origin, pr: scenario.hang }, controller.signal)
  await pending.until(/2 checks, 2 pending/)
  const [{ pid } = { pid: 0 }] = await h.calls()
  expect(alive(pid)).toBe(true)
  controller.abort()
  expect(parse(await pending.done)).toMatchObject({ outcome: 'cancelled', isError: true })
  expect(alive(pid)).toBe(false)

  const background = parseHandle(await h.call({ ...origin, pr: scenario.hang, background: true }).done)
  await vi.waitFor(async () => expect(await h.calls()).toHaveLength(2))
  const second = (await h.calls())[1]?.pid ?? 0
  await h.shutdown()
  expect(alive(second)).toBe(false)
  expect(h.sent).toStrictEqual([])
  expect(h.statuses.filter(([key]) => key === `pstack-watch-${background.id}`).at(-1)?.[1]).toBeUndefined()
})

test('cancelling during the final status read cancels the watch instead of reporting it completed', async () => {
  const h = await harness()
  const controller = new AbortController()
  const pending = h.call({ ...origin, pr: scenario.statusHangs }, controller.signal)
  await vi.waitFor(async () =>
    expect((await h.calls()).map((entry) => entry.argv[1])).toStrictEqual(['checks', 'view'])
  )
  const view = (await h.calls())[1]?.pid ?? 0
  expect(alive(view)).toBe(true)
  controller.abort()

  const response = parse(await pending.done)
  expect(response).toMatchObject({ outcome: 'cancelled', isError: true })
  expect(response.exitCode).toBeUndefined()
  expect(response.snapshotError).toBeUndefined()
  expect(response.output).toBeUndefined()
  expect(alive(view)).toBe(false)
  expect(h.entries).toStrictEqual([])
  expect(await readJson(join(h.evidenceDir, `${response.id}.status.json`))).toMatchObject({ state: 'cancelled' })
})

test('stopping a background watch during its final status read keeps a cancelled result and never wakes', async () => {
  const h = await harness()
  const started = parseHandle(await h.call({ ...origin, pr: scenario.statusHangs, background: true }).done)
  const id = String(started.id)
  await vi.waitFor(async () => expect(await h.calls()).toHaveLength(2))
  expect(parseHandle(await h.call({ action: 'stop', id }).done)).toMatchObject({ id, outcome: 'cancelled' })
  expect(parse(await h.call({ action: 'list', id }).done)).toMatchObject({ id, outcome: 'cancelled', isError: true })
  expect(h.sent).toStrictEqual([])
  expect(h.entries).toStrictEqual([])
})

test('the local cap ends an Origin watch that never finishes and skips the status read', async () => {
  const h = await harness()
  const response = await h.run({ ...origin, pr: scenario.hang, timeoutSeconds: 1 })
  expect(response).toMatchObject({ outcome: 'timeout', isError: true })
  const seen = await h.calls()
  expect(seen.map((entry) => entry.argv[1])).toStrictEqual(['checks'])
  expect(alive(seen[0]?.pid ?? 0)).toBe(false)
})

test('a missing Origin CLI ends as a failed result', async () => {
  const h = await harness({ originExecutable: '/nonexistent/origin', originExecutableArgs: [] })
  expect(await h.run({ ...origin, pr: 1 })).toMatchObject({
    outcome: 'failed',
    reason: expect.stringContaining('could not start watcher'),
    isError: true
  })
  expect(h.statuses.at(-1)?.[1]).toBeUndefined()
})

if (process.platform !== 'win32')
  test('Origin evidence is readable only by its owner on POSIX', async () => {
    const h = await harness()
    const response = await h.run({ ...origin, pr: scenario.passes })
    expect((await stat(response.evidence)).mode & PERMISSION_BITS).toBe(PRIVATE_FILE_MODE)
  })

test('invalid Origin requests fail before any process or evidence file exists', async () => {
  const h = await harness()
  await expect(h.call({ ...origin }).done).rejects.toThrow('forge origin requires pr')
  await expect(h.call({ ...origin, pr: 1, mode: 'stack' }).done).rejects.toThrow('forge origin does not support mode')
  await expect(
    h.call({ ...origin, pr: 1, stackPrs: [1, 2], intervalSeconds: 10, allowDraft: true }).done
  ).rejects.toThrow('forge origin does not support stackPrs, intervalSeconds, allowDraft')
  await expect(h.call({ ...origin, pr: 1, owner: 'acme' }).done).rejects.toThrow(
    'owner and repo must be given together for Origin'
  )
  await expect(h.call({ ...origin, pr: 1, repo: 'widgets' }).done).rejects.toThrow(
    'owner and repo must be given together for Origin'
  )
  await expect(h.call({ ...origin, pr: 1, statusOnly: true, background: true }).done).rejects.toThrow(
    'statusOnly runs in the foreground'
  )
  expect(await h.calls()).toStrictEqual([])
  await expect(readdir(h.evidenceDir)).rejects.toMatchObject({ code: 'ENOENT' })
})

test('a background Origin watch without a deliverable Pi mode is rejected before any process or evidence file', async () => {
  const h = await harness({}, { ui: false })
  await expect(h.call({ ...origin, pr: scenario.passes, background: true }).done).rejects.toThrow(
    'background watches need a TUI or RPC session'
  )
  expect(await h.calls()).toStrictEqual([])
  await expect(readdir(h.evidenceDir)).rejects.toMatchObject({ code: 'ENOENT' })
  expect([h.statuses, h.entries, h.sent]).toStrictEqual([[], [], []])
  expect(await h.run({ ...origin, pr: scenario.passes })).toMatchObject({ outcome: 'completed', exitCode: 0 })
})

test('a finished background Origin watch stays retrievable by id as a completed result', async () => {
  const h = await harness()
  const started = parseHandle(await h.call({ ...origin, pr: scenario.failing, background: true }).done)
  const { message } = await h.wake
  expect(message.details).toMatchObject({ id: started.id, outcome: 'completed', error: false })
  let retrieved: ReturnType<typeof parse> | undefined
  await vi.waitFor(async () => {
    retrieved = parse(await h.call({ action: 'list', id: started.id }).done)
    assert(retrieved.outcome === 'completed')
  })
  expect(retrieved).toMatchObject({ id: started.id, forge: 'origin', exitCode: 1, isError: false })
})
