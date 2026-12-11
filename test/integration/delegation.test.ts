import { execFile } from 'node:child_process'
import { access, mkdir, symlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'
import { type FixtureRequest, fixture } from '../helpers/model-fixture.mts'
import { createFixtureSession } from '../helpers/session.ts'

const fixtureFile = 'result.txt'
const fixtureText = 'A delegate read this from disk.'
const privateFile = 'outside.txt'
const privateContents = 'The delegate cannot see this file.'
const role = 'swarm workers'
const exec = promisify(execFile)
const unknownId = 'deadbeef-dead-dead-dead-deaddeaddead'
const httpOk = 200
const oversizedOutput = 15_000
const oversizedInput = 2_000_001
const longOutput = 'x'.repeat(oversizedOutput)

function call(name: string, args: Record<string, unknown>) {
  return { calls: [{ name, args }] }
}

function messages(request: FixtureRequest) {
  const user = request.messages.findLast((message) => message.role === 'user')
  const end = request.messages.at(-1)
  return {
    user: JSON.stringify(user?.content ?? ''),
    tool: end?.role === 'tool' ? JSON.stringify(end.content) : undefined
  }
}

function respond(request: FixtureRequest) {
  const { user, tool } = messages(request)
  if (user.includes('WORKER_READ')) return tool ? { text: tool } : call('read', { path: fixtureFile })
  if (user.includes('WORKER_ESCAPE')) return tool ? { text: tool } : call('read', { path: `../${privateFile}` })
  if (user.includes('WORKER_DIRECTORY')) return tool ? { text: tool } : call('read', { path: '.' })
  if (user.includes('WORKER_BIG')) return tool ? { text: tool } : call('read', { path: 'oversized.txt' })
  if (user.includes('WORKER_LONG')) return { text: longOutput }
  if (user.includes('WORKER_GUIDE')) {
    const guide = fileURLToPath(new URL('../../docs/harness/pi.md', import.meta.url))
    return tool ? { text: tool } : call('read', { path: guide })
  }
  if (user.includes('WORKER_WRITE'))
    return tool ? { text: tool } : call('write', { path: 'created.txt', content: fixtureText })
  if (user.includes('WORKER_FAIL')) return { error: 'Scripted provider failure.' }
  if (user.includes('WORKER_REJECT')) return { error: 'model_not_found' }
  if (user.includes('PARENT_LIST') && !tool) return call('pstack_workers', { action: 'list' })
  if (user.includes('PARENT_UNKNOWN') && !tool)
    return call('pstack_workers', {
      action: 'wait',
      ids: [unknownId]
    })
  if (user.includes('PARENT_BAD_WAIT') && !tool) return call('pstack_workers', { action: 'wait' })
  if (!tool) {
    const operation = /PARENT_([A-Z]+)/.exec(user)?.[1] ?? 'READ'
    const resume = /resume ([a-f0-9-]{36})/.exec(user)?.[1]
    const base = /base ([a-f0-9]{40})/.exec(user)?.[1]
    const access = operation === 'WRITE' ? 'worktree' : 'read'
    const selected = operation === 'GUIDE' ? { kind: 'poteto-agent' } : {}
    return call('pstack_delegate', {
      role,
      brief: `WORKER_${operation}`,
      access,
      ...selected,
      ...(resume ? { resume } : {}),
      ...(base ? { base } : {})
    })
  }
  const id = /Started ([a-f0-9-]{36})/.exec(tool)?.[1]
  if (id) return call('pstack_workers', { action: user.includes('PARENT_CANCEL') ? 'cancel' : 'wait', ids: [id] })
  return { text: tool }
}

it('starts Pi workers, collects actual file results, resumes with a fresh transcript and denies escapes', async () => {
  const fx = await fixture(respond)
  const { session } = await createFixtureSession(fx)
  try {
    await writeFile(join(fx.cwd, fixtureFile), fixtureText)
    await writeFile(join(fx.root, privateFile), privateContents)
    if (process.platform !== 'win32') await symlink(join(fx.root, privateFile), join(fx.cwd, 'link.txt'))
    await session.prompt('PARENT_READ')
    expect(session.getLastAssistantText()).toContain(fixtureText)
    await session.prompt('PARENT_LIST')
    const listed = session.getLastAssistantText() ?? ''
    expect(listed).toMatch(/read: complete/)
    const id = /[a-f0-9-]{36}/.exec(listed)?.[0]
    expect(id).toBeDefined()
    await session.reload()
    await session.prompt('PARENT_LIST')
    expect(session.getLastAssistantText()).toMatch(/previous session/)
    await session.prompt(`PARENT_READ resume ${id}`)
    expect(session.getLastAssistantText()).toContain(fixtureText)
    await session.prompt('PARENT_ESCAPE')
    expect(session.getLastAssistantText()).toMatch(/outside the delegate scope/)
    expect(session.getLastAssistantText()).not.toContain(privateContents)
    await session.prompt('PARENT_FAIL')
    expect(session.getLastAssistantText()).toMatch(/failed/)
    await session.prompt('PARENT_REJECT')
    expect(session.getLastAssistantText()).toMatch(/provider rejected this worker model/)
    await session.prompt('PARENT_READ')
    expect(session.getLastAssistantText()).toContain(fixtureText)
    const fallback = fx.requests.findLast((request) => messages(request).user.includes('WORKER_READ'))
    expect(fallback?.model).toBe('fixture-model')
    await session.prompt('PARENT_WRITE')
    expect(session.getLastAssistantText()).toMatch(/requires a trusted project/)
    await expect(access(join(fx.cwd, 'created.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
    await session.prompt('PARENT_UNKNOWN')
    expect(session.getLastAssistantText()).toMatch(/No active-runtime result/)
    await session.prompt('PARENT_BAD_WAIT')
    expect(session.getLastAssistantText()).toMatch(/Provide the worker IDs/)
    await session.prompt(`PARENT_READ resume ${unknownId}`)
    expect(session.getLastAssistantText()).toMatch(/finished worker/)
  } finally {
    session.dispose()
    await fx.close()
  }
})

it.each(['pstack/models.json', 'pstack-models.json'])('reports a fallback and warns once for %s', async (file) => {
  const fx = await fixture(respond)
  const { session } = await createFixtureSession(fx)
  const settingsPath = join(fx.agent, file)
  try {
    await mkdir(dirname(settingsPath), { recursive: true })
    await writeFile(join(fx.cwd, fixtureFile), fixtureText)
    await writeFile(
      settingsPath,
      JSON.stringify({
        defaults: 2,
        budget: 'small',
        roles: { [role]: ['fixture/unavailable'] }
      })
    )
    await session.prompt('PARENT_READ')
    await session.prompt('PARENT_READ')
    const starts = session.messages.filter(
      (message) => message.role === 'toolResult' && message.toolName === 'pstack_delegate'
    )
    expect(JSON.stringify(starts[0])).toContain('Used role default.')
    expect(JSON.stringify(starts[0])).toContain('predate defaults 3')
    expect(JSON.stringify(starts[1])).not.toContain('predate defaults 3')
    expect(session.getLastAssistantText()).toContain(fixtureText)
  } finally {
    session.dispose()
    await fx.close()
  }
})

it('preserves a specialist brief, bounds output and refuses non-regular or oversized delegate input', async () => {
  const fx = await fixture(respond)
  const { session } = await createFixtureSession(fx)
  try {
    await writeFile(join(fx.cwd, 'oversized.txt'), Buffer.alloc(oversizedInput))
    await session.prompt('PARENT_DIRECTORY')
    expect(session.getLastAssistantText()).toContain('regular files')
    await session.prompt('PARENT_BIG')
    expect(session.getLastAssistantText()).toContain('up to 2 MB')
    await session.prompt('PARENT_LONG')
    expect(session.getLastAssistantText()).toContain('Truncated.')
    await session.prompt('PARENT_GUIDE')
    expect(session.getLastAssistantText()).toContain('Pstack in Pi')
    const kickoff = fx.requests.find((request) => messages(request).user.includes('WORKER_GUIDE'))
    expect(messages(kickoff ?? { model: '', messages: [] }).user).toContain('Mode file:')
  } finally {
    session.dispose()
    await fx.close()
  }
})

it('cancels a delegate without losing its identity on the parent branch', async () => {
  const fx = await fixture((request, response) => {
    if (messages(request).user.includes('WORKER_CANCEL')) {
      response.writeHead(httpOk, { 'content-type': 'text/event-stream' }).flushHeaders()
      return undefined
    }
    return respond(request)
  })
  const { session } = await createFixtureSession(fx)
  try {
    await session.prompt('PARENT_LIST')
    expect(session.getLastAssistantText()).toMatch(/No workers on this branch/)
    await session.prompt('PARENT_CANCEL')
    expect(session.getLastAssistantText()).toMatch(/cancelled/)
    await session.prompt('PARENT_LIST')
    expect(session.getLastAssistantText()).toMatch(/read: cancelled/)
  } finally {
    session.dispose()
    await fx.close()
  }
})

it('returns a delegate result after 40 successful tool calls', async () => {
  const fileCount = 40
  const files = Array.from({ length: fileCount }, (_, index) => `input-${index}.txt`)
  const fx = await fixture((request) => {
    const { user } = messages(request)
    if (!user.includes('WORKER_RESEARCH')) return respond(request)
    const results = request.messages.filter((message) => message.role === 'tool')
    const next = files[results.length]
    if (next) return call('read', { path: next })
    return { text: `Read all ${fileCount} files. Last result: ${JSON.stringify(results.at(-1)?.content)}` }
  })
  const { session } = await createFixtureSession(fx)
  try {
    await Promise.all(files.map((file) => writeFile(join(fx.cwd, file), `Contents of ${file}`)))
    await session.prompt('PARENT_RESEARCH')
    expect(session.getLastAssistantText()).toContain(`Read all ${fileCount} files.`)
    expect(session.getLastAssistantText()).toContain(`Contents of ${files.at(-1)}`)
  } finally {
    session.dispose()
    await fx.close()
  }
})

it('starts two isolated worker sessions before either is allowed to finish', async () => {
  const lanes = ['A', 'B']
  const arrived = new Set<string>()
  const bothReady = Promise.withResolvers<void>()
  const fx = await fixture(async (request) => {
    const { user, tool } = messages(request)
    const lane = lanes.find((candidate) => user.includes(`WORKER_READ ${candidate}`))
    if (lane && !tool) {
      arrived.add(lane)
      if (arrived.size === lanes.length) bothReady.resolve()
      await bothReady.promise
      return respond(request)
    }
    if (!user.includes('PARENT_PARALLEL') || user.includes('WORKER_READ')) return respond(request)
    if (!tool)
      return {
        calls: lanes.map((lane) => ({
          name: 'pstack_delegate',
          args: { role, brief: `WORKER_READ ${lane}` }
        }))
      }
    if (tool.includes('Started ')) {
      const ends = request.messages.slice(-2)
      const ids = ends.flatMap((message) => /Started ([a-f0-9-]{36})/.exec(JSON.stringify(message.content))?.[1] ?? [])
      return call('pstack_workers', { action: 'wait', ids })
    }
    return { text: tool }
  })
  const { session } = await createFixtureSession(fx)
  try {
    await writeFile(join(fx.cwd, fixtureFile), fixtureText)
    await session.prompt('PARENT_PARALLEL')
    expect(arrived).toEqual(new Set(lanes))
    expect(session.getLastAssistantText()?.split(fixtureText).slice(1)).toHaveLength(lanes.length)
    const results = session.messages.filter(
      (message) => message.role === 'toolResult' && message.toolName === 'pstack_delegate'
    )
    expect(results).toHaveLength(lanes.length)
  } finally {
    bothReady.resolve()
    session.dispose()
    await fx.close()
  }
})

it('keeps writes out of the parent and leaves a refused worktree request without side effects', async () => {
  const fx = await fixture(respond)
  const { session, ui } = await createFixtureSession(fx, 'rpc', true)
  const execute = async (...args: string[]) => {
    const result = await exec('git', args, { cwd: fx.cwd, env: fx.env })
    return result.stdout
  }
  let approve = false
  try {
    await execute('init', '-q')
    await execute(
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      'commit',
      '--allow-empty',
      '-qm',
      'Fixture'
    )
    await session.bindExtensions({ mode: 'rpc', uiContext: { ...ui, confirm: async () => approve } })
    const before = await execute('worktree', 'list', '--porcelain')
    await session.prompt('PARENT_WRITE')
    expect(session.getLastAssistantText()).toMatch(/did not approve/)
    expect(await execute('worktree', 'list', '--porcelain')).toBe(before)
    approve = true
    const base = (await execute('rev-parse', 'HEAD')).trim()
    await session.prompt(`PARENT_WRITE base ${base}`)
    expect(session.getLastAssistantText()).toMatch(/complete/)
    expect(await execute('worktree', 'list', '--porcelain')).toContain('/checkout')
    await expect(access(join(fx.cwd, 'created.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
    await session.prompt('PARENT_LIST')
    const id = /[a-f0-9-]{36}/.exec(session.getLastAssistantText() ?? '')?.[0]
    expect(id).toBeDefined()
    await session.prompt(`PARENT_WRITE resume ${id}`)
    expect(session.getLastAssistantText()).toContain('Writable worker resume is unavailable.')
    await session.prompt(`PARENT_READ resume ${id}`)
    expect(session.getLastAssistantText()).toContain('keeps its access and role kind')
  } finally {
    session.dispose()
    await fx.close()
  }
})
