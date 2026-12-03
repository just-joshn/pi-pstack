import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'

import { expect, test, vi } from 'vitest'

import { piArguments, probe, serve, validateRequest } from '../../src/jobs/remote-runner.mjs'
import { workerArgs } from '../../src/internal/delegate.ts'
import { isRecord } from '../../src/lib/validation.ts'
import { absentCommit, environmentOf, oversizedPrompt, pushedRepo, scratch, fakePiPath } from './remote-fixture.ts'

const sha = absentCommit('c')
const repo = '/srv/git/project.git'
const waitOptions = { timeout: 10_000, interval: 25 }
const EXIT_BAD_REQUEST = 2
const EXIT_TIMEOUT = 124
const EXIT_STOPPED = 143

const run = (over: object = {}) => ({
  v: 1,
  type: 'run',
  id: 'worker-1-abcd1234',
  repo,
  sha,
  model: 'anthropic/claude-opus-5-5',
  thinking: 'high',
  readOnly: true,
  prompt: 'review the checkout',
  timeoutMs: 60_000,
  ...over
})
const host = environmentOf(['PSTACK_REMOTE_ALLOWED_REPOS', repo])
const HOST_LIMIT_MS = 3000
const OVER_LIMIT_MS = 4000
const OVERSIZED_REQUEST_LENGTH = 2_200_000
const RETAINED_MAX_RUNTIME = '7200000'
const RETAINED_MAX_RUNTIME_MS = 7_200_000

test('a valid read-only request for an allowed repository is accepted', () => {
  expect(validateRequest(run(), host)).toStrictEqual({
    id: 'worker-1-abcd1234',
    repo,
    sha,
    model: 'anthropic/claude-opus-5-5',
    thinking: 'high',
    prompt: 'review the checkout',
    timeoutMs: 60_000
  })
  expect(validateRequest(run({ shell: false }), host)).toStrictEqual(validateRequest(run(), host))
})

test.each([
  ['an unknown request type', { type: 'exec' }, /unsupported request/],
  ['another protocol version', { v: 2 }, /unsupported request/],
  ['a repository the host does not allow', { repo: '/other.git' }, /repository is not allowed/],
  ['a write request', { readOnly: false }, /read-only workers only/],
  ['a request for a shell', { shell: true }, /remote runner does not allow a shell/],
  ['an id that is not a plain token', { id: '../escape' }, /invalid worker id/],
  ['a short commit', { sha: 'abc123' }, /invalid commit id/],
  ['a model that looks like an option', { model: '--tools=bash' }, /invalid model/],
  ['an unknown thinking level', { thinking: 'extreme' }, /invalid thinking level/],
  ['an empty prompt', { prompt: '' }, /prompt must be/],
  ['an oversized prompt', { prompt: oversizedPrompt }, /prompt must be/],
  ['a timeout below the floor', { timeoutMs: 10 }, /outside this host's limit/],
  ['a timeout above the host limit', { timeoutMs: 20_000_000 }, /outside this host's limit/],
  ['a fractional timeout', { timeoutMs: 1500.5 }, /outside this host's limit/]
])('refuses %s', (_name, over, message) => {
  expect(() => validateRequest(run(over), host)).toThrow(message)
})

test('refuses a host with no allowlist and a payload that is not a request', () => {
  expect(() => validateRequest(run(), {})).toThrow(/not provisioned/)
  expect(() => validateRequest('text', host)).toThrow(/unsupported request/)
  expect(() => validateRequest(null, host)).toThrow(/unsupported request/)
  expect(() =>
    validateRequest(run({ timeoutMs: OVER_LIMIT_MS }), {
      ...host,
      ...environmentOf(['PSTACK_REMOTE_MAX_RUNTIME_MS', String(HOST_LIMIT_MS)])
    })
  ).toThrow(/limit of 3000 ms/)
})

test('remote Pi uses the same restricted tools as a local read-only worker without a shell', () => {
  const request = validateRequest(run(), host)
  const local = workerArgs({
    model: request.model,
    thinking: 'high',
    readOnly: true,
    sessionDir: '/session',
    sessionId: request.id,
    prompt: request.prompt
  })
  expect(piArguments(request, '/session')).toStrictEqual(local)
})

function io(env: NodeJS.ProcessEnv) {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  const out: string[] = []
  const err: string[] = []
  stdout.on('data', (chunk) => out.push(String(chunk)))
  stderr.on('data', (chunk) => err.push(String(chunk)))
  const controller = new AbortController()
  return {
    stdin,
    stdout,
    stderr,
    controller,
    env,
    signal: controller.signal,
    records: () =>
      out
        .join('')
        .split('\n')
        .filter(Boolean)
        .map((line): Record<string, unknown> => {
          const parsed: unknown = JSON.parse(line)
          return isRecord(parsed) ? parsed : {}
        }),
    stderrText: () => err.join('')
  }
}

async function provisioned(...extra: [name: string, value: string][]) {
  const source = await pushedRepo()
  const root = await scratch('pstack-runner-work-')
  const pi = fakePiPath
  const environment = environmentOf(
    ['PATH', process.env.PATH],
    ['PSTACK_REMOTE_ALLOWED_REPOS', source.origin],
    ['PSTACK_REMOTE_PI_BIN', pi],
    ['PSTACK_REMOTE_WORK_ROOT', root],
    ...extra
  )
  return {
    source,
    root,
    environment,
    request: (over: object = {}) => ({ ...run({ repo: source.origin, sha: source.sha }), ...over })
  }
}

const send = (stream: PassThrough, request: object) => stream.write(`${JSON.stringify(request)}\n`)

test('serving a request checks out the commit, answers with the receipt first and removes its scratch directory', async () => {
  const { source, root, environment, request } = await provisioned()
  const channel = io(environment)
  const done = serve(channel)
  send(channel.stdin, request())
  expect(await done).toBe(0)
  const [first, ...rest] = channel.records()
  expect(first).toMatchObject({
    type: 'pstack_remote_receipt',
    v: 1,
    sha: source.sha,
    head: source.sha,
    repo: source.origin
  })
  expect(rest.map((record) => record.type)).toStrictEqual(['agent_start', 'message_end', 'agent_settled'])
  expect(await readdir(root)).toStrictEqual([])
})

test('the scratch directory and its Pi session are kept when the operator asks for it', async () => {
  const { root, environment, request } = await provisioned(['PSTACK_REMOTE_RETAIN', '1'])
  const channel = io(environment)
  const done = serve(channel)
  send(channel.stdin, request())
  expect(await done).toBe(0)
  const [kept] = await readdir(root)
  expect(kept).toMatch(/^pstack-remote-/)
  expect(await readdir(join(root, kept ?? ''))).toContain('repo')
})

test('a request that is not valid is refused with exit 2 and nothing is checked out', async () => {
  const { root, environment, request } = await provisioned()
  const bad = io(environment)
  const done = serve(bad)
  send(bad.stdin, request({ readOnly: false }))
  expect(await done).toBe(2)
  expect(bad.stderrText()).toMatch(/read-only workers only/)
  expect(bad.records()).toStrictEqual([])
  expect(await readdir(root)).toStrictEqual([])
  const garbage = io(environment)
  const parsed = serve(garbage)
  garbage.stdin.write('{not json\n')
  expect(await parsed).toBe(2)
})

test('an oversized request and a closed stdin are refused', async () => {
  const { environment } = await provisioned()
  const huge = io(environment)
  const oversized = serve(huge)
  huge.stdin.write('x'.repeat(OVERSIZED_REQUEST_LENGTH))
  expect(await oversized).toBe(2)
  expect(huge.stderrText()).toMatch(/too large/)
  const hugeWithNewline = io(environment)
  const oversizedLine = serve(hugeWithNewline)
  hugeWithNewline.stdin.write(`${'x'.repeat(OVERSIZED_REQUEST_LENGTH)}\n`)
  expect(await oversizedLine).toBe(2)
  expect(hugeWithNewline.stderrText()).toMatch(/too large/)
  const closed = io(environment)
  const ended = serve(closed)
  closed.stdin.end()
  expect(await ended).toBe(2)
  expect(closed.stderrText()).toMatch(/stdin closed before a request/)
})

test('a checkout that fails sends no receipt and starts no Pi', async () => {
  const { environment, request } = await provisioned()
  const channel = io(environment)
  const done = serve(channel)
  send(channel.stdin, request({ sha: absentCommit('a') }))
  expect(await done).toBe(2)
  expect(channel.records()).toStrictEqual([])
})

test('a lost parent stops the worker', async () => {
  const { root, environment, request } = await provisioned()
  const pidFile = join(root, 'pi.pid')
  const channel = io(environment)
  const done = serve(channel)
  send(channel.stdin, request({ prompt: `MODE:hang PIDFILE=${pidFile}` }))
  await vi.waitFor(() => readFile(pidFile, 'utf8'), waitOptions)
  channel.stdin.end()
  expect(await done).toBe(EXIT_STOPPED)
  const pid = Number(await readFile(pidFile, 'utf8'))
  await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), waitOptions)
})

test('a lost output stream stops the worker and removes its checkout', async () => {
  const { root, environment, request } = await provisioned()
  const pidFile = join(root, 'pi.pid')
  const channel = io(environment)
  const outputError = vi.fn()
  channel.stdout.once('error', outputError)
  const done = serve(channel)
  send(channel.stdin, request({ prompt: `MODE:hang PIDFILE=${pidFile}`, timeoutMs: HOST_LIMIT_MS }))
  const pid = await vi.waitFor(async () => Number(await readFile(pidFile, 'utf8')), waitOptions)
  const disconnected = Error('output disconnected')
  channel.stdout.destroy(disconnected)
  expect(await done).toBe(EXIT_STOPPED)
  expect(outputError).toHaveBeenCalledWith(disconnected)
  expect(() => process.kill(pid, 0)).toThrow()
  expect(await readdir(root)).toStrictEqual(['pi.pid'])
})

test('the request deadline stops a hung worker', async () => {
  const { root, environment, request } = await provisioned()
  const pidFile = join(root, 'pi.pid')
  const channel = io(environment)
  const done = serve(channel)
  send(channel.stdin, request({ prompt: `MODE:hang PIDFILE=${pidFile}`, timeoutMs: 1000 }))
  expect(await done).toBe(EXIT_TIMEOUT)
  const pid = Number(await readFile(pidFile, 'utf8'))
  await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), waitOptions)
})

test('a signal to the runner stops the worker, and one that arrives before Pi starts runs nothing', async () => {
  const { root, environment, request } = await provisioned()
  const pidFile = join(root, 'pi.pid')
  const channel = io(environment)
  const done = serve(channel)
  send(channel.stdin, request({ prompt: `MODE:hang PIDFILE=${pidFile}` }))
  await vi.waitFor(() => readFile(pidFile, 'utf8'), waitOptions)
  channel.controller.abort()
  expect(await done).toBe(EXIT_STOPPED)
  const early = io(environment)
  early.controller.abort()
  const idle = serve(early)
  send(early.stdin, request())
  expect(await idle).toBe(EXIT_STOPPED)
})

test('a Pi that cannot start fails the run without hanging', async () => {
  const { environment, request } = await provisioned(['PSTACK_REMOTE_PI_BIN', join(process.cwd(), 'no-such-pi-binary')])
  const channel = io(environment)
  const done = serve(channel)
  send(channel.stdin, request())
  expect(await done).toBe(1)
  expect(channel.stderrText()).toMatch(/could not start Pi/)
})

test('a probe reports what the host provides and nothing secret', async () => {
  const { source, environment } = await provisioned(
    ['PSTACK_REMOTE_MAX_RUNTIME_MS', RETAINED_MAX_RUNTIME],
    ['ANTHROPIC_API_KEY', 'sk-secret']
  )
  const channel = io(environment)
  expect(await probe(channel)).toBe(0)
  const [record] = channel.records()
  expect(record).toMatchObject({
    type: 'pstack_remote_probe',
    v: 1,
    pi: '1.7.0-fake',
    allowedRepos: [source.origin],
    maxRuntimeMs: RETAINED_MAX_RUNTIME_MS
  })
  expect(String(record?.git)).toMatch(/^git version/)
  expect(JSON.stringify(record)).not.toContain('sk-secret')
})

test('aborting or failing stdin while waiting for a request exits cleanly without hanging', async () => {
  const { environment } = await provisioned()
  const aborted = io(environment)
  const abortedDone = serve(aborted)
  aborted.controller.abort()
  expect(await abortedDone).toBe(EXIT_STOPPED)

  const errored = io(environment)
  const erroredDone = serve(errored)
  errored.stdin.destroy(new Error('pipe broken'))
  expect(await erroredDone).toBe(EXIT_BAD_REQUEST)
  expect(errored.stderrText()).toMatch(/pipe broken/)
})
