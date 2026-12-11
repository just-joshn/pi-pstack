import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionManager } from '@earendil-works/pi-coding-agent'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { transcriptLocator, workerRefs, workerRoot } from '../../src/worker-refs.ts'

const worker = '11111111-2222-3333-4444-555555555555'
const file = '2026-12-10T00-00-00-000Z_0a1b2c.jsonl'
const legacy = { id: worker, access: 'read', kind: 'general', file } as const
const timestamp = new Date(0).toISOString()
const legacyDepth = 8
const oversizedHeader = 9000
let root: string
let cwd: string
let sessions: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'pstack-refs-'))
  cwd = join(root, 'workspace')
  sessions = join(root, 'sessions')
  await Promise.all([mkdir(cwd), mkdir(sessions), mkdir(join(root, 'agent'))])
  vi.stubEnv('PI_CODING_AGENT_DIR', join(root, 'agent'))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

async function savedSession(
  id: string,
  options: { parentSession?: string; directory?: string; workspace?: string } = {}
) {
  const path = join(options.directory ?? sessions, `${id}.jsonl`)
  const header = {
    type: 'session',
    version: 3,
    id,
    timestamp,
    cwd: options.workspace ?? cwd,
    parentSession: options.parentSession
  }
  await writeFile(path, `${JSON.stringify(header)}\n`)
  return path
}

async function locateLegacy(parentSession: string, id = 'child') {
  const path = await savedSession(id, { parentSession })
  return transcriptLocator({ cwd, sessionManager: SessionManager.open(path, sessions, cwd) })(legacy)
}

async function savedTranscript(owner: string) {
  const directory = join(workerRoot(cwd, owner), worker)
  await mkdir(directory, { recursive: true })
  const path = join(directory, file)
  await writeFile(path, '{}\n')
  return realpath(path)
}

it('ignores malformed and off-branch worker references', () => {
  const sessionManager = SessionManager.inMemory(cwd)
  const rootId = sessionManager.appendCustomEntry('pstack.worker.v1', legacy)
  sessionManager.appendCustomEntry('pstack.worker.v2', { ...legacy, session: 'off-branch' })
  sessionManager.branch(rootId)
  sessionManager.appendCustomEntry('pstack.worker.v2', { ...legacy, session: 'origin' })
  sessionManager.appendCustomEntry('pstack.worker.v2', { ...legacy, session: '../outside' })
  sessionManager.appendCustomEntry('pstack.worker.v1', { ...legacy, file: '../unrelated.jsonl' })

  expect(workerRefs({ cwd, sessionManager })).toEqual([legacy, { ...legacy, session: 'origin' }])
})

it('resolves new references by their origin and legacy references in the original session', async () => {
  const original = await savedTranscript('origin')
  const clone = SessionManager.inMemory(cwd, { id: 'clone' })
  const owner = SessionManager.inMemory(cwd, { id: 'origin' })
  await expect(transcriptLocator({ cwd, sessionManager: clone })({ ...legacy, session: 'origin' })).resolves.toBe(
    original
  )
  await expect(transcriptLocator({ cwd, sessionManager: owner })(legacy)).resolves.toBe(original)
  await expect(
    transcriptLocator({ cwd, sessionManager: clone })({ ...legacy, session: 'missing' })
  ).resolves.toBeUndefined()
})

it('finds a legacy transcript through same-workspace ancestors up to the bounded depth', async () => {
  const original = await savedTranscript('origin')
  let parent = await savedSession('origin')
  for (let hop = 1; hop < legacyDepth; hop++) {
    parent = await savedSession(`hop${hop}`, { parentSession: parent })
  }
  await expect(locateLegacy(parent)).resolves.toBe(original)
  const tooDeep = await savedSession('last-hop', { parentSession: parent })
  await expect(locateLegacy(tooDeep)).resolves.toBeUndefined()
})

it('refuses legacy parents outside the session directory or from a different workspace', async () => {
  await savedTranscript('origin')
  const outside = await savedSession('origin', { directory: root })
  const differentWorkspace = await savedSession('origin', { workspace: join(root, 'other-workspace') })
  await expect(locateLegacy(outside)).resolves.toBeUndefined()
  await expect(locateLegacy(differentWorkspace)).resolves.toBeUndefined()
})

it('stops legacy lookup at missing, malformed, cyclic or unbounded headers', async () => {
  const broken = join(sessions, 'broken.jsonl')
  const long = join(sessions, 'long.jsonl')
  await writeFile(broken, 'not json\n')
  await writeFile(long, 'x'.repeat(oversizedHeader))
  const cycle = await savedSession('loop', { parentSession: join(sessions, 'loop.jsonl') })
  for (const parent of [join(sessions, 'missing.jsonl'), 'relative.jsonl', broken, long, cycle]) {
    await expect(locateLegacy(parent)).resolves.toBeUndefined()
  }
})

it('rejects a worker transcript path that is not a regular file', async () => {
  const directory = join(workerRoot(cwd, 'origin'), worker)
  await mkdir(join(directory, file), { recursive: true })
  const sessionManager = SessionManager.inMemory(cwd, { id: 'origin' })
  await expect(transcriptLocator({ cwd, sessionManager })({ ...legacy, session: 'origin' })).rejects.toThrow(
    /bounded regular file/
  )
})

it('rejects a worker transcript symlink outside its storage directory', async () => {
  const sessionManager = SessionManager.inMemory(cwd, { id: 'origin' })
  const directory = workerRoot(cwd, 'origin')
  const target = join(root, 'unrelated-worker')
  await mkdir(directory, { recursive: true })
  await mkdir(target)
  await writeFile(join(target, file), '{}\n')
  await symlink(target, join(directory, worker), 'junction')
  await expect(transcriptLocator({ cwd, sessionManager })({ ...legacy, session: 'origin' })).rejects.toThrow(
    /escaped its storage/
  )
})
