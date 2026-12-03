import { chmod, mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { delimiter, isAbsolute, join, relative, sep } from 'node:path'

import { expect, test, vi } from 'vitest'

import {
  authorizeRemote,
  loadRemoteConfig,
  probeRemote,
  resolveExecutable,
  runRemoteWorker
} from '../../src/internal/remote-transport.ts'
import type { RemoteTarget } from '../../src/lib/remote-workers.ts'
import { REPORT_LIMIT } from '../../src/internal/worker-events.ts'
import { isRecord } from '../../src/lib/validation.ts'
import { alive } from './process-fixtures.ts'
import {
  absentCommit,
  configFor,
  execTarget,
  oversizedPrompt,
  provisionHost,
  pushedRepo,
  runnerPath,
  scratch,
  writeConfig,
  fakePiPath
} from './remote-fixture.ts'
import { exists, spawned } from './support.ts'

const workerId = 'worker-1-abcd1234'
const hangTimeoutMs = 1500
const SHORT_SHA_LENGTH = 12
const WORLD_WRITABLE = 0o666
const OVERSIZED_CONFIG_BYTES = 70_000
const waitOptions = { timeout: 10_000, interval: 25 }

const event = (value: object) => JSON.stringify(value)
const piStream = (text: string) => [
  event({ type: 'agent_start' }),
  event({
    type: 'message_end',
    message: {
      role: 'assistant',
      provider: 'fake',
      model: 'model',
      stopReason: 'stop',
      content: [{ type: 'text', text }]
    }
  }),
  event({ type: 'agent_settled', aborted: false })
]
const receipt = (repo: string, sha: string, over: object = {}) =>
  event({
    type: 'pstack_remote_receipt',
    v: 1,
    id: workerId,
    repo,
    sha,
    head: sha,
    node: 'v0',
    platform: 'test',
    arch: 'test',
    host: 'test-host',
    ...over
  })

async function fixture() {
  const repo = await pushedRepo()
  const dir = await scratch()
  const pi = fakePiPath
  const work = await provisionHost({ repos: [repo.origin], pi })
  return { repo, dir, pi, work }
}

function remoteFor(repo: { origin: string; sha: string }, overrides: Partial<RemoteTarget> = {}) {
  return { target: execTarget(repo.origin, overrides), sha: repo.sha, bin: process.execPath }
}

const runFor = (sessionDir: string, over: object = {}) => ({
  id: workerId,
  model: 'fake/model',
  thinking: 'high',
  prompt: 'review the pinned checkout',
  sessionDir,
  signal: undefined,
  onActivity: undefined,
  ...over
})

function seenBy(report: string) {
  const parsed: unknown = JSON.parse(report)
  if (!isRecord(parsed)) throw new Error('the fake Pi report is not an object')
  return parsed
}

async function scriptedRunner(dir: string, lines: string[], tail: 'exit' | 'hang' = 'exit') {
  const pidFile = join(dir, 'runner.pid')
  const path = join(dir, 'scripted-runner.mjs')
  await writeFile(
    path,
    `import { writeFileSync } from 'node:fs'
process.stdin.once('data', () => {
  writeFileSync(${JSON.stringify(pidFile)}, String(process.pid))
  // Exit only after stdout drains; a pipe write can still be pending when write() returns.
  process.stdout.write(${JSON.stringify(`${lines.join('\n')}\n`)}, () => {
    if (${tail === 'exit'}) process.exit(0)
  })
  if (${tail === 'hang'}) setInterval(() => undefined, 1000)
})
`
  )
  return { path, pidFile }
}

const readPid = async (path: string) => Number(await readFile(path, 'utf8'))

test('a worker runs against the exact dispatched commit and the receipt names it', async () => {
  const { repo, dir, work } = await fixture()
  vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ambient-provider-key')
  vi.stubEnv('GITHUB_TOKEN', 'ghp-ambient-token')
  vi.stubEnv('PSTACK_TEST_PASSED', 'operator-passed')
  const activity: string[] = []
  const outcome = await runRemoteWorker(
    remoteFor(repo),
    runFor(dir, { onActivity: (a: { preview: string }) => activity.push(a.preview) })
  )
  expect(outcome.status).toBe('success')
  const seen = seenBy(outcome.report)
  expect(seen.head).toBe(repo.sha)
  const checkout = relative(await realpath(work), String(seen.cwd))
  expect(checkout).not.toBe('')
  expect(checkout.split(sep)[0]).not.toBe('..')
  expect(isAbsolute(checkout)).toBe(false)
  expect(seen.cwd).not.toBe(await realpath(repo.work))
  expect(outcome.evidence.verified).toBe(true)
  expect(outcome.evidence.receipt?.head).toBe(repo.sha)
  expect(outcome.evidence.dispatchedSha).toBe(repo.sha)
  const saved = JSON.parse(await readFile(outcome.evidence.evidencePath, 'utf8'))
  expect(saved).toMatchObject({
    target: 'lab',
    transport: expect.stringContaining('exec'),
    dispatchedSha: repo.sha,
    verified: true,
    outcome: { status: 'success' },
    isolation: { declared: 'shared', machineIsolation: false, verifiedByPstack: false, onLocalHost: true }
  })
  expect(saved.limitation).toMatch(/does not prove where the worker ran/)
  expect(saved.limitation).toMatch(/reported this machine's own host name/)
  const request = JSON.parse(await readFile(join(dir, 'remote-request.json'), 'utf8'))
  expect(request).toMatchObject({ id: workerId, sha: repo.sha, repo: repo.origin, readOnly: true })
})

test('a declared machine boundary is contradicted when the runner reports this machine, and the evidence says so', async () => {
  const { repo, dir } = await fixture()
  const machine = execTarget(repo.origin, { environment: { id: 'claimed-machine', isolation: 'machine' } })
  const outcome = await runRemoteWorker({ target: machine, sha: repo.sha, bin: process.execPath }, runFor(dir))
  expect(outcome.status).toBe('success')
  expect(outcome.evidence.isolation).toMatchObject({ declared: 'machine', machineIsolation: false, onLocalHost: true })
  expect(outcome.evidence.isolation.note).toMatch(/did not hold/)
  const readiness = await probeRemote(machine)
  expect(readiness.state).toBe('not-ready')
  expect(readiness.checks.find((check) => check.name === 'separate host')?.ok).toBe(false)
})

test('the transport child gets an allowlisted environment and the Pi worker is read-only and isolated', async () => {
  const { repo, dir } = await fixture()
  vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ambient-provider-key')
  vi.stubEnv('GITHUB_TOKEN', 'ghp-ambient-token')
  vi.stubEnv('PSTACK_TEST_PASSED', 'operator-passed')
  const outcome = await runRemoteWorker(remoteFor(repo), runFor(dir))
  const seen = seenBy(outcome.report)
  expect(seen.secrets).toStrictEqual([
    ['ANTHROPIC_API_KEY', null],
    ['GITHUB_TOKEN', null],
    ['PSTACK_TEST_PASSED', 'operator-passed']
  ])
  expect(seen.args).toStrictEqual([
    '--mode',
    'json',
    '--no-approve',
    '--no-extensions',
    '--no-skills',
    '--no-prompt-templates',
    '--no-themes',
    '--no-mcp',
    '--tools',
    'read,grep,find,ls',
    '--session-dir',
    expect.stringContaining('session'),
    '--session-id',
    workerId,
    '--model',
    'fake/model',
    '--thinking',
    'high',
    '--'
  ])
})

test('an ssh transport carries the request on stdin and fixed hardened options in argv', async () => {
  const { repo, dir } = await fixture()
  const log = join(dir, 'ssh-argv.json')
  const ssh = join(dir, 'fake-ssh.mjs')
  await writeFile(
    ssh,
    `import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
writeFileSync(process.env.FAKE_SSH_LOG, JSON.stringify({ argv: process.argv.slice(2), env: Object.keys(process.env) }))
spawn(process.execPath, [${JSON.stringify(runnerPath)}], { stdio: 'inherit' }).on('close', (code) => process.exit(code ?? 1))
`
  )
  vi.stubEnv('FAKE_SSH_LOG', log)
  const target = execTarget(repo.origin, {
    transport: {
      type: 'ssh',
      executable: ssh,
      host: 'build.internal',
      user: 'pstack',
      port: 2222,
      runner: '/opt/pstack/run'
    },
    passEnv: ['FAKE_SSH_LOG', 'PSTACK_REMOTE_ALLOWED_REPOS', 'PSTACK_REMOTE_PI_BIN', 'PSTACK_REMOTE_WORK_ROOT']
  })
  const prompt = 'TASK-TEXT-MUST-NOT-APPEAR-IN-ARGV'
  const outcome = await runRemoteWorker({ target, sha: repo.sha, bin: ssh }, runFor(dir, { prompt }))
  expect(outcome.status).toBe('success')
  const { argv, env } = JSON.parse(await readFile(log, 'utf8'))
  expect(argv).toStrictEqual([
    '-T',
    ...['batchmode=yes', 'stricthostkeychecking=yes', 'clearallforwardings=yes', 'forwardagent=no'].flatMap((o) => [
      '-o',
      o
    ]),
    ...['forwardx11=no', 'permitlocalcommand=no', 'connecttimeout=15', 'serveraliveinterval=10'].flatMap((o) => [
      '-o',
      o
    ]),
    '-p',
    '2222',
    '-l',
    'pstack',
    '--',
    'build.internal',
    '/opt/pstack/run'
  ])
  expect(JSON.stringify(argv)).not.toContain(prompt)
  expect(JSON.stringify(argv)).not.toContain(repo.sha)
  expect(env).not.toContain('SSH_AUTH_SOCK')
  expect(seenBy(outcome.report).prompt).toBe(prompt)
})

test('an unreachable ssh target fails closed through the real ssh client and never falls back to local work', async () => {
  const { repo, dir, work } = await fixture()
  const mark = join(work, 'pi-started')
  const target = execTarget(repo.origin, {
    transport: { type: 'ssh', executable: 'ssh', host: '127.0.0.1', port: 1, runner: '/opt/pstack/run' },
    passEnv: []
  })
  const bin = (await resolveExecutable('ssh')) ?? 'ssh'
  const outcome = await runRemoteWorker({ target, sha: repo.sha, bin }, runFor(dir, { prompt: `MARK=${mark}` }))
  expect(outcome.status).toBe('failed')
  expect(outcome.evidence).toMatchObject({ verified: false, receipt: null, dispatchedSha: repo.sha })
  expect(await exists(mark)).toBe(false)
})

test('a host that is not provisioned for the repository refuses before any Pi starts', async () => {
  const { repo, dir, work } = await fixture()
  const mark = join(work, 'pi-started')
  vi.stubEnv('PSTACK_REMOTE_ALLOWED_REPOS', '/some/other/repository.git')
  const outcome = await runRemoteWorker(remoteFor(repo), runFor(dir, { prompt: `MARK=${mark}` }))
  expect(outcome).toMatchObject({ status: 'failed', reason: 'worker exited (2)' })
  expect(outcome.diagnostics).toMatch(/repository is not allowed on this host/)
  expect(outcome.evidence.verified).toBe(false)
  expect(await exists(mark)).toBe(false)
})

test('a host with no repository allowlist is not provisioned and runs nothing', async () => {
  const { repo, dir, work } = await fixture()
  const mark = join(work, 'pi-started')
  vi.stubEnv('PSTACK_REMOTE_ALLOWED_REPOS', '')
  const outcome = await runRemoteWorker(remoteFor(repo), runFor(dir, { prompt: `MARK=${mark}` }))
  expect(outcome.status).toBe('failed')
  expect(outcome.diagnostics).toMatch(/not provisioned/)
  expect(await exists(mark)).toBe(false)
})

test('a commit the repository does not have fails the checkout and runs nothing', async () => {
  const { repo, dir, work } = await fixture()
  const mark = join(work, 'pi-started')
  const missing = absentCommit('a')
  const outcome = await runRemoteWorker(
    { target: execTarget(repo.origin), sha: missing, bin: process.execPath },
    runFor(dir, { prompt: `MARK=${mark}` })
  )
  expect(outcome).toMatchObject({ status: 'failed' })
  expect(outcome.evidence.verified).toBe(false)
  expect(await exists(mark)).toBe(false)
})

test('a receipt for a different commit fails the run, kills the runner and accepts no report', async () => {
  const { repo, dir } = await fixture()
  const wrong = absentCommit('b')
  const runner = await scriptedRunner(
    dir,
    [receipt(repo.origin, repo.sha, { head: wrong }), ...piStream('looks fine')],
    'hang'
  )
  const target = execTarget(repo.origin, { transport: { type: 'exec', command: [process.execPath, runner.path] } })
  const outcome = await runRemoteWorker({ target, sha: repo.sha, bin: process.execPath }, runFor(dir))
  expect(outcome).toMatchObject({
    status: 'failed',
    reason: `remote checkout is at ${wrong}, not the dispatched ${repo.sha}`
  })
  expect(outcome.evidence).toMatchObject({ verified: false, receipt: null })
  await vi.waitFor(async () => expect(alive(await readPid(runner.pidFile))).toBe(false), waitOptions)
})

test.each([
  ['a different worker', { id: 'worker-9-ffffffff' }, /different worker/],
  ['a different repository', { repo: '/elsewhere.git' }, /different repository/],
  ['a malformed receipt', { head: undefined }, /malformed receipt/]
])('a receipt naming %s is rejected', async (_name, over, reason) => {
  const { repo, dir } = await fixture()
  const runner = await scriptedRunner(dir, [receipt(repo.origin, repo.sha, over), ...piStream('done')])
  const target = execTarget(repo.origin, { transport: { type: 'exec', command: [process.execPath, runner.path] } })
  const outcome = await runRemoteWorker({ target, sha: repo.sha, bin: process.execPath }, runFor(dir))
  expect(outcome.status).toBe('failed')
  expect('reason' in outcome && outcome.reason).toMatch(reason)
})

test('worker output before the receipt is not accepted', async () => {
  const { repo, dir } = await fixture()
  const runner = await scriptedRunner(dir, [...piStream('early'), receipt(repo.origin, repo.sha)])
  const target = execTarget(repo.origin, { transport: { type: 'exec', command: [process.execPath, runner.path] } })
  const outcome = await runRemoteWorker({ target, sha: repo.sha, bin: process.execPath }, runFor(dir))
  expect(outcome).toMatchObject({ status: 'failed', reason: 'remote runner sent output before its checkout receipt' })
  expect(outcome.report).toBe('')
})

test('a second receipt mid-stream is rejected', async () => {
  const { repo, dir } = await fixture()
  const runner = await scriptedRunner(dir, [
    receipt(repo.origin, repo.sha),
    receipt(repo.origin, repo.sha),
    ...piStream('done')
  ])
  const target = execTarget(repo.origin, { transport: { type: 'exec', command: [process.execPath, runner.path] } })
  const outcome = await runRemoteWorker({ target, sha: repo.sha, bin: process.execPath }, runFor(dir))
  expect(outcome).toMatchObject({ status: 'failed', reason: 'remote runner sent a second receipt' })
})

test('a long remote report is capped with a notice that no local transcript holds the rest', async () => {
  const { repo, dir } = await fixture()
  const text = 'r'.repeat(REPORT_LIMIT * 2)
  const runner = await scriptedRunner(dir, [receipt(repo.origin, repo.sha), ...piStream(text)])
  const target = execTarget(repo.origin, { transport: { type: 'exec', command: [process.execPath, runner.path] } })
  const outcome = await runRemoteWorker({ target, sha: repo.sha, bin: process.execPath }, runFor(dir))
  expect(outcome.status).toBe('success')
  expect(outcome.report.length).toBe(REPORT_LIMIT)
  expect(text.startsWith(outcome.report.replace(/\n\[Report truncated\.[^\]]*\]$/, ''))).toBe(true)
  expect(outcome.report).toMatch(
    /\[Report truncated\. The remote worker has no local transcript.*PSTACK_REMOTE_RETAIN=1\.\]$/
  )
  expect(outcome.report).not.toContain('saved Pi session')
})

test('a clean Pi stream without any receipt is a failure, not a success', async () => {
  const { repo, dir } = await fixture()
  const runner = await scriptedRunner(dir, piStream('unverified'))
  const target = execTarget(repo.origin, { transport: { type: 'exec', command: [process.execPath, runner.path] } })
  const outcome = await runRemoteWorker({ target, sha: repo.sha, bin: process.execPath }, runFor(dir))
  expect(outcome.status).toBe('failed')
  expect(outcome.evidence.verified).toBe(false)
})

test('a Pi that reports a different model than selected fails even with a good receipt', async () => {
  const { repo, dir } = await fixture()
  const outcome = await runRemoteWorker(remoteFor(repo), runFor(dir, { prompt: 'MODE:wrong-model' }))
  expect(outcome.status).toBe('failed')
})

test('the deadline stops a hung worker on both ends', async () => {
  const { repo, dir, work } = await fixture()
  const pidFile = join(work, 'pi.pid')
  const remote = remoteFor(repo, { timeoutMs: hangTimeoutMs })
  const outcome = await runRemoteWorker(remote, runFor(dir, { prompt: `MODE:hang PIDFILE=${pidFile}` }))
  expect(outcome).toMatchObject({ status: 'stopped', reason: 'timeout' })
  await vi.waitFor(async () => expect(alive(await readPid(pidFile))).toBe(false), waitOptions)
})

test('cancelling stops the transport and the remote worker', async () => {
  const { repo, dir, work } = await fixture()
  const pidFile = join(work, 'pi.pid')
  const controller = new AbortController()
  const running = runRemoteWorker(
    remoteFor(repo),
    runFor(dir, { prompt: `MODE:hang PIDFILE=${pidFile}`, signal: controller.signal })
  )
  await vi.waitFor(() => readFile(pidFile, 'utf8'), waitOptions)
  controller.abort()
  expect(await running).toMatchObject({ status: 'stopped', reason: 'cancelled' })
  await vi.waitFor(async () => expect(alive(await readPid(pidFile))).toBe(false), waitOptions)
})

test('an oversized brief is refused before anything is started', async () => {
  const { repo, dir, work } = await fixture()
  const mark = join(work, 'pi-started')
  await expect(
    runRemoteWorker(remoteFor(repo), runFor(dir, { prompt: `MARK=${mark} ${oversizedPrompt}` }))
  ).rejects.toThrow(/too large/)
  expect(await exists(join(dir, 'remote-request.json'))).toBe(false)
  expect(await exists(mark)).toBe(false)
})

test('a probe is ready only when the runner is provisioned for the target repository', async () => {
  const { repo } = await fixture()
  const ready = await probeRemote(execTarget(repo.origin))
  expect(ready.state).toBe('ready')
  expect(ready.checks.every((check) => check.ok)).toBe(true)
  expect(ready.probe).toMatchObject({ pi: '1.7.0-fake', allowedRepos: [repo.origin] })
  vi.stubEnv('PSTACK_REMOTE_ALLOWED_REPOS', '/not/this.git')
  const unprovisioned = await probeRemote(execTarget(repo.origin))
  expect(unprovisioned.state).toBe('not-ready')
  expect(unprovisioned.checks.find((check) => check.name === 'repository')?.ok).toBe(false)
})

test('a probe reports a missing Pi, a short runtime limit, a missing executable and a crashed runner', async () => {
  const { repo, dir } = await fixture()
  vi.stubEnv('PSTACK_REMOTE_PI_BIN', join(dir, 'no-such-pi'))
  vi.stubEnv('PSTACK_REMOTE_MAX_RUNTIME_MS', '5000')
  const weak = await probeRemote(execTarget(repo.origin))
  expect(weak.state).toBe('not-ready')
  const failing = weak.checks.filter((check) => !check.ok).map((check) => check.name)
  expect(failing).toStrictEqual(['pi', 'runtime limit'])
  const missing = await probeRemote(
    execTarget(repo.origin, { transport: { type: 'exec', command: [join(dir, 'absent'), 'x'] } })
  )
  expect(missing).toMatchObject({ state: 'not-ready', reason: 'the transport executable was not found' })
  const silent = await scriptedRunner(dir, [])
  const quiet = await probeRemote(
    execTarget(repo.origin, { transport: { type: 'exec', command: [process.execPath, silent.path] } })
  )
  expect(quiet).toMatchObject({ state: 'not-ready' })
  const crash = join(dir, 'crash.mjs')
  await writeFile(crash, 'process.exit(7)\n')
  const crashed = await probeRemote(
    execTarget(repo.origin, { transport: { type: 'exec', command: [process.execPath, crash] } })
  )
  expect(crashed).toMatchObject({ state: 'not-ready' })
  expect('reason' in crashed && crashed.reason).toMatch(/probe failed/)

  const controller = new AbortController()
  const hang = join(dir, 'hang-probe.mjs')
  await writeFile(hang, 'setInterval(() => undefined, 1000)\n')
  const probing = probeRemote(
    execTarget(repo.origin, { transport: { type: 'exec', command: [process.execPath, hang] } }),
    controller.signal
  )
  controller.abort(new Error('probe aborted'))
  await expect(probing).rejects.toThrow()
})

test('resolveExecutable ignores directories on PATH and matches executable files', async () => {
  const executableMode = 0o700
  const dir = await scratch()
  const first = join(dir, 'first')
  const second = join(dir, 'second')
  await mkdir(join(first, 'my-tool'), { recursive: true })
  await mkdir(second, { recursive: true })
  const tool = join(second, 'my-tool')
  await writeFile(tool, '#!/bin/sh\nexit 0\n')
  await chmod(tool, executableMode)
  expect(await resolveExecutable('my-tool', `${first}${delimiter}${second}`)).toBe(tool)
})

test('the configuration is read only when it belongs to the operator and nobody else can write it', async () => {
  const agent = await scratch()
  vi.stubEnv('PI_CODING_AGENT_DIR', agent)
  expect(await loadRemoteConfig()).toBeUndefined()
  const target = {
    transport: { type: 'exec', command: [process.execPath, runnerPath] },
    repo: '/r.git',
    environment: { id: 'h', isolation: 'shared' }
  }
  const path = await writeConfig(agent, configFor({ lab: target }))
  expect([...((await loadRemoteConfig())?.keys() ?? [])]).toStrictEqual(['lab'])
  await writeConfig(agent, configFor({ lab: target }), WORLD_WRITABLE)
  const permissive = await loadRemoteConfig(path).then(
    () => 'loaded',
    (error: unknown) => String(error)
  )
  expect(permissive).toMatch(process.platform === 'win32' ? /^loaded$/ : /must not be writable by group or others/)
  await writeConfig(agent, '{"version":1,"targets":{}}')
  await expect(loadRemoteConfig()).rejects.toThrow(/1 to 16 targets/)
  await writeConfig(agent, 'not json')
  await expect(loadRemoteConfig()).rejects.toThrow(/Invalid JSON/)
  await writeConfig(agent, ' '.repeat(OVERSIZED_CONFIG_BYTES))
  await expect(loadRemoteConfig()).rejects.toThrow(/at most 65536 bytes/)
})

test('authorization refuses every unavailable or unauthorized request, and nothing falls back to local', async () => {
  const repo = await pushedRepo()
  const agent = await scratch()
  vi.stubEnv('PI_CODING_AGENT_DIR', agent)
  const git = realGit(repo.work)
  const base = { remote: 'lab', mode: 'single', readOnly: undefined, base: undefined }
  await expect(authorizeRemote(git, base)).rejects.toThrow(/No remote workers are configured.*will not run locally/)
  const target = {
    transport: { type: 'exec', command: [process.execPath, runnerPath] },
    repo: repo.origin,
    environment: { id: 'h', isolation: 'shared' }
  }
  await writeConfig(
    agent,
    configFor({
      lab: target,
      'missing-exec': { ...target, transport: { type: 'exec', command: [join(agent, 'absent')] } },
      other: { ...target, repo: 'git@example.com:org/other.git' }
    })
  )
  await expect(authorizeRemote(git, { ...base, remote: 'nope' })).rejects.toThrow(
    /Unknown remote target.*lab, missing-exec, other/
  )
  await expect(authorizeRemote(git, { ...base, mode: 'arena' })).rejects.toThrow(/mode single or swarm/)
  await expect(authorizeRemote(git, { ...base, readOnly: false })).rejects.toThrow(/read-only/)
  await expect(authorizeRemote(git, { ...base, remote: 'missing-exec' })).rejects.toThrow(/executable was not found/)
  await expect(authorizeRemote(git, { ...base, remote: 'other' })).rejects.toThrow(/not this repository's origin/)
  vi.stubEnv('PSTACK_BENNY_RUN', '1')
  await expect(authorizeRemote(git, base)).rejects.toThrow(/not available in Benny runs/)
  vi.unstubAllEnvs()
  vi.stubEnv('PI_CODING_AGENT_DIR', agent)
  const pinned = await authorizeRemote(git, base)
  expect(pinned).toMatchObject({ sha: repo.sha, bin: process.execPath })
  expect((await authorizeRemote(git, { ...base, base: repo.sha.slice(0, SHORT_SHA_LENGTH) })).sha).toBe(repo.sha)
  await repo.git('commit', '--quiet', '--allow-empty', '-m', 'local only')
  await expect(authorizeRemote(git, base)).rejects.toThrow(/is not on origin/)
  await expect(authorizeRemote(git, { ...base, base: '--upload-pack=x' })).rejects.toThrow(/Invalid base ref/)
})

function realGit(cwd: string) {
  return {
    async probe(args: string[], at = cwd) {
      const { status, stdout, stderr } = await spawned('git', args, { cwd: at })
      return { code: status, stdout, stderr, killed: false, truncated: false }
    },
    async run(args: string[], at = cwd) {
      const { status, stdout, stderr } = await spawned('git', args, { cwd: at })
      if (status !== 0) throw new Error(`git ${args[0]} failed: ${stderr}`)
      return stdout
    }
  }
}
