import { access, readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import type {
  ExecResult,
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionToolContext
} from '@earendil-works/pi-coding-agent'
import { expect, test, vi } from 'vitest'

import { backgroundWorkers, listWorkers } from '../../src/internal/background.ts'
import { registerDelegation } from '../../src/internal/delegate.ts'
import { isRecord } from '../../src/lib/validation.ts'
import { busyPaths } from '../../src/internal/worktrees.ts'
import {
  absentCommit,
  configFor,
  provisionHost,
  pushedRepo,
  remoteEnvNames,
  runnerPath,
  scratch,
  writeConfig,
  fakePiPath
} from './remote-fixture.ts'
import { model, testContext, testPi, testRegistry } from './pi-fixture.ts'
import { spawned } from './support.ts'

type Context = ExtensionCommandContext & ExtensionToolContext
type Tool = {
  execute(
    id: string,
    params: unknown,
    signal: AbortSignal | undefined,
    onUpdate: undefined,
    ctx: Context
  ): Promise<{ content: { type: string; text?: string }[]; isError?: boolean }>
}

const hangTimeoutMs = 1500
const sessionId = 'remote-session'

/** The real delegation tool and command on a real repository, with the real transport and no mocked process. */
async function harness(work: string, agentDir: string, spawnedBins: string[] = []) {
  vi.stubEnv('PI_CODING_AGENT_DIR', agentDir)
  const tools = new Map<string, Tool>()
  const pi: ExtensionAPI = testPi({
    getThinkingLevel: () => 'off',
    registerTool: (tool) => tools.set(tool.name, tool),
    getCommands: () => [],
    appendEntry: () => undefined,
    exec: async (bin, args, options): Promise<ExecResult> => {
      spawnedBins.push(bin)
      const { status, stdout, stderr } = await spawned(bin, args, { cwd: options?.cwd })
      return { code: status, stdout, stderr, killed: false, truncated: false }
    }
  })
  const registry = testRegistry()
  registry.getAvailable = () => [model('anthropic', 'claude')]
  registry.getRegisteredProviderIds = () => []
  const base = testContext()
  const ctx: Context = {
    ...base,
    cwd: work,
    mode: 'print',
    ['hasUI']: false,
    model: model('anthropic', 'claude'),
    scopedModels: [],
    modelRegistry: registry,
    sessionManager: { ...base.sessionManager, getSessionId: () => sessionId, getBranch: () => [] }
  }
  const background = backgroundWorkers()
  const active = busyPaths()
  registerDelegation(pi, active, background)
  const artifacts = join(agentDir, 'pstack', 'sessions', sessionId)
  const call = async (params: object) => {
    const tool = tools.get('pstack_delegate')
    if (!tool) throw new Error('pstack_delegate is not registered')
    return tool.execute('test', params, undefined, undefined, ctx)
  }
  const listed = () => listWorkers(join(artifacts, 'workers'), background, active)
  return { call, artifacts, background, spawnedBins, listed }
}

function payload(response: { content: { text?: string }[] }) {
  const parsed: unknown = JSON.parse(response.content[0]?.text ?? 'null')
  if (!isRecord(parsed)) throw new Error('the tool result is not an object')
  return parsed
}
const records = (value: unknown) => (Array.isArray(value) ? value.filter(isRecord) : [])
const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false
  )

async function remoteSetup(targetOver: object = {}) {
  const repo = await pushedRepo()
  const dir = await scratch()
  const agent = await scratch('pstack-agent-')
  const pi = fakePiPath
  await provisionHost({ repos: [repo.origin], pi })
  const target = {
    transport: { type: 'exec', command: [process.execPath, runnerPath] },
    repo: repo.origin,
    environment: { id: 'test-host', isolation: 'shared', description: 'a local stand-in, not a remote machine' },
    passEnv: remoteEnvNames,
    ...targetOver
  }
  await writeConfig(agent, configFor({ lab: target }))
  const spawnedBins: string[] = []
  return { repo, dir, agent, h: await harness(repo.work, agent, spawnedBins), spawnedBins }
}

const swarm = {
  mode: 'swarm',
  tasks: ['review the first slice', 'review the second slice'],
  model: 'anthropic/claude',
  thinking: 'high',
  remote: 'lab'
}

test('a remote swarm runs read-only workers at the pinned commit without any local checkout', async () => {
  const { repo, h } = await remoteSetup()
  const response = await h.call(swarm)
  const output = payload(response)
  const outputs = records(output.outputs)
  expect(outputs).toHaveLength(2)
  for (const outcome of outputs) {
    expect(outcome.status).toBe('fulfilled')
    const value = isRecord(outcome.value) ? outcome.value : {}
    expect(value.base).toBe(repo.sha)
    expect(value.remote).toMatchObject({
      target: 'lab',
      dispatchedSha: repo.sha,
      verified: true,
      receipt: { head: repo.sha },
      isolation: { declared: 'shared', machineIsolation: false, verifiedByPstack: false, onLocalHost: true }
    })
    const seen = JSON.parse(String(value.summary))
    expect(seen.head).toBe(repo.sha)
    expect(seen.cwd).not.toBe(repo.work)
    expect(seen.prompt).toMatch(/Remote worker: your checkout is .* at [0-9a-f]{40}, read-only/)
    expect(seen.prompt).toMatch(/Parent diff artifact unavailable/)
    expect(seen.args).toContain('--no-mcp')
    expect(seen.args).toContain('read,grep,find,ls')
    const record = JSON.parse(await readFile(join(String(value.sessionDir), 'worker.json'), 'utf8'))
    expect(record).toMatchObject({ readOnly: true, remote: { target: 'lab', repo: repo.origin, sha: repo.sha } })
    expect(record.cwd).toBe(value.sessionDir)
  }
  const listed = await h.listed()
  expect(listed.map((row) => row.remote)).toStrictEqual([
    { target: 'lab', repo: repo.origin, sha: repo.sha },
    { target: 'lab', repo: repo.origin, sha: repo.sha }
  ])
  expect(String(output.warning)).toMatch(/Remote workers:.*remote\.verified.*remote\.limitation/)
  expect(await exists(join(h.artifacts, 'worktrees'))).toBe(false)
  expect(await exists(join(String(output.dir), 'parent.diff'))).toBe(false)
})

test('a remote request with no operator configuration fails before any process or checkout and never runs locally', async () => {
  const repo = await pushedRepo()
  const agent = await scratch('pstack-agent-')
  const spawnedBins: string[] = []
  const h = await harness(repo.work, agent, spawnedBins)
  await expect(h.call(swarm)).rejects.toThrow(/No remote workers are configured.*will not run locally/)
  expect(spawnedBins).toStrictEqual([])
  expect(await exists(h.artifacts)).toBe(false)
})

test('a remote request the operator did not authorize is refused before local work', async () => {
  const { h, spawnedBins } = await remoteSetup({ repo: 'git@example.com:org/another-repository.git' })
  await expect(h.call(swarm)).rejects.toThrow(/not this repository's origin/)
  await expect(h.call({ ...swarm, remote: 'nowhere' })).rejects.toThrow(/Unknown remote target.*lab/)
  expect(spawnedBins.every((bin) => bin === 'git')).toBe(true)
  expect(await exists(join(h.artifacts, 'worktrees'))).toBe(false)
  expect(await exists(join(h.artifacts, 'workers'))).toBe(false)
})

test('remote workers are read-only, single or swarm, and cannot be resumed or mixed with resume', async () => {
  const { h, spawnedBins } = await remoteSetup()
  await expect(h.call({ ...swarm, readOnly: false })).rejects.toThrow(/Remote workers are read-only/)
  await expect(h.call({ mode: 'arena', tasks: ['x'], rubric: 'r', remote: 'lab' })).rejects.toThrow(
    /mode single or swarm/
  )
  await expect(h.call({ mode: 'single', tasks: ['x'], remote: 'lab', resume: '/tmp/anything' })).rejects.toThrow(
    /omit .*remote/
  )
  expect(spawnedBins).toStrictEqual([])
  const first = payload(await h.call({ ...swarm, mode: 'single', tasks: ['one'] }))
  const value = records(first.outputs)[0]?.value
  const sessionDir = isRecord(value) ? String(value.sessionDir) : ''
  await expect(h.call({ mode: 'single', tasks: ['again'], resume: sessionDir })).rejects.toThrow(
    /ran remotely and cannot be resumed/
  )
})

test('a shell-enabled worker role is refused before the remote batch creates artifacts', async () => {
  const { h } = await remoteSetup()
  await expect(h.call({ ...swarm, role: 'ci-watcher' })).rejects.toThrow(/Remote read-only workers cannot use bash/)
  expect(await exists(h.artifacts)).toBe(false)
})

test('a failed receipt makes a single remote worker a tool error with the reason', async () => {
  const { repo, dir, agent, h } = await remoteSetup()
  const script = join(dir, 'lying-runner.mjs')
  const receipt = JSON.stringify({
    type: 'pstack_remote_receipt',
    v: 1,
    repo: repo.origin,
    sha: repo.sha,
    head: absentCommit('f')
  })
  await writeFile(
    script,
    `process.stdin.once('data', () => { process.stdout.write(${JSON.stringify(`${receipt}\n`)}); process.exit(0) })\n`
  )
  await writeConfig(
    agent,
    configFor({
      lab: {
        transport: { type: 'exec', command: [process.execPath, script] },
        repo: repo.origin,
        environment: { id: 'test-host', isolation: 'shared' }
      }
    })
  )
  const response = await h.call({ ...swarm, mode: 'single', tasks: ['one'] })
  expect(response.isError).toBe(true)
  expect(String(response.content[0]?.text)).toMatch(/failed \(remote runner sent a malformed receipt\)/)
})

test('a background remote worker is still bounded by the target timeout', async () => {
  const { repo, h } = await remoteSetup({ timeoutMs: hangTimeoutMs })
  const pidFile = join(await scratch(), 'pi.pid')
  const started = payload(
    await h.call({ ...swarm, mode: 'single', tasks: [`MODE:hang PIDFILE=${pidFile}`], background: true })
  )
  const [handle] = records(started.background)
  const id = String(handle?.id)
  expect(handle?.base).toBe(repo.sha)
  await h.background.wait(id)
  const status = JSON.parse(await readFile(join(String(started.dir), `${id}.status.json`), 'utf8'))
  expect(status.state).toBe('failed')
  expect(status.error).toMatch(/timeout/)
  const pid = Number(await readFile(pidFile, 'utf8'))
  await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 10_000, interval: 25 })
  expect(await readdir(join(String(started.dir), id))).toContain('remote-receipt.json')
})

test('a checkout receipt from this host does not prove separate-machine isolation', async () => {
  const { h } = await remoteSetup({ environment: { id: 'test-host', isolation: 'machine' } })
  const output = payload(await h.call(swarm))
  const value = records(output.outputs)[0]?.value
  const remote = isRecord(value) ? value.remote : undefined
  expect(remote).toMatchObject({
    verified: true,
    isolation: { declared: 'machine', machineIsolation: false, onLocalHost: true }
  })
  expect(JSON.stringify(remote)).toMatch(/did not hold: this run was not on a separate machine/)
})
