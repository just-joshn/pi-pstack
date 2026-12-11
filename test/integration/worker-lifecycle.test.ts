import { readdir, rm } from 'node:fs/promises'
import { dirname } from 'node:path'
import { expect, it } from 'vitest'
import { type FixtureRequest, fixture } from '../helpers/model-fixture.mts'
import { createFixtureSession } from '../helpers/session.ts'

const httpOk = 200
const runtimeKey = 'runtime-key-0123456789'
const workerText = 'child finished its review'

function messages(request: FixtureRequest) {
  const user = request.messages.findLast((message) => message.role === 'user')
  const end = request.messages.at(-1)
  const text = JSON.stringify(user?.content ?? '')
  return {
    worker: text.includes('worker.md before anything else'),
    user: text,
    tool: end?.role === 'tool' ? JSON.stringify(end.content) : undefined
  }
}

function call(name: string, args: Record<string, unknown>) {
  return { calls: [{ name, args }] }
}

function parent(request: FixtureRequest) {
  const { user, tool } = messages(request)
  if (tool) return { text: tool }
  const brief = /PARENT_START (WORKER_[A-Z]+)/.exec(user)?.[1]
  if (brief) return call('pstack_delegate', { role: 'swarm workers', brief })
  const resume = /PARENT_RESUME ([a-f0-9-]{36})/.exec(user)?.[1]
  if (resume) return call('pstack_delegate', { role: 'swarm workers', brief: 'WORKER_AGAIN', resume })
  const ids = /PARENT_(WAIT|CANCEL) ([a-f0-9-]{36})/.exec(user)
  if (ids) return call('pstack_workers', { action: ids[1]?.toLowerCase(), ids: [ids[2]] })
  return { text: 'parent idle' }
}

function startedId(text: string | undefined) {
  const id = /Started ([a-f0-9-]{36})/.exec(text ?? '')?.[1]
  if (!id) throw new Error(`Expected a started worker, got: ${text}`)
  return id
}

it('authenticates workers with the parent runtime API key and reports provider errors without the key', async () => {
  const seen: string[] = []
  const fx = await fixture((request, response) => {
    const { user, worker } = messages(request)
    seen.push(String(response.req.headers.authorization))
    if (response.req.headers.authorization !== `Bearer ${runtimeKey}`) return { error: 'invalid x-api-key' }
    if (worker && user.includes('WORKER_DENIED')) return { error: `quota exhausted for key ${runtimeKey}` }
    if (worker) return { text: workerText }
    return parent(request)
  })
  const { session } = await createFixtureSession(fx)
  try {
    await session.modelRuntime.setRuntimeApiKey('fixture', runtimeKey)
    await session.prompt('PARENT_START WORKER_KEY')
    await session.prompt(`PARENT_WAIT ${startedId(session.getLastAssistantText())}`)
    expect(session.getLastAssistantText()).toContain(workerText)
    expect(new Set(seen)).toEqual(new Set([`Bearer ${runtimeKey}`]))
    await session.prompt('PARENT_START WORKER_DENIED')
    await session.prompt(`PARENT_WAIT ${startedId(session.getLastAssistantText())}`)
    const failure = session.getLastAssistantText() ?? ''
    expect(failure).toMatch(/failed/)
    expect(failure).toContain('quota exhausted for key')
    expect(JSON.stringify(session.messages)).not.toContain(runtimeKey)
  } finally {
    session.dispose()
    await fx.close()
  }
})

async function slowWorkerSession() {
  let gate = Promise.withResolvers<void>()
  const release = {
    resolve: () => gate.resolve(),
    hold: () => {
      gate = Promise.withResolvers<void>()
    }
  }
  const hanging = Promise.withResolvers<void>()
  const fx = await fixture(async (request, response) => {
    const { user, tool, worker } = messages(request)
    if (worker) {
      await gate.promise
      return { text: workerText }
    }
    if (user.includes('PARENT_HANG') && !tool) {
      response.writeHead(httpOk, { 'content-type': 'text/event-stream' }).flushHeaders()
      hanging.resolve()
      return undefined
    }
    return parent(request)
  })
  const notices: string[] = []
  const { session, sessionManager, ui } = await createFixtureSession(fx, 'rpc')
  await session.bindExtensions({ mode: 'rpc', uiContext: { ...ui, notify: (message) => notices.push(message) } })
  return { fx, session, sessionManager, notices, release, hanging }
}

it('keeps background workers running when the operator interrupts a later turn or a wait', async () => {
  const { fx, session, notices, release, hanging } = await slowWorkerSession()
  try {
    await session.prompt('PARENT_START WORKER_SLOW')
    const id = startedId(session.getLastAssistantText())
    const unrelated = session.prompt('PARENT_HANG')
    await hanging.promise
    await session.abort()
    await unrelated
    const waiting = Promise.withResolvers<void>()
    const unsubscribe = session.subscribe((event) => {
      if (event.type === 'tool_execution_start' && event.toolName === 'pstack_workers') waiting.resolve()
    })
    const interruptedWait = session.prompt(`PARENT_WAIT ${id}`)
    await waiting.promise
    unsubscribe()
    await session.abort()
    await interruptedWait
    release.resolve()
    await session.prompt(`PARENT_WAIT ${id}`)
    expect(session.getLastAssistantText()).toContain(`${id} complete`)
    expect(session.getLastAssistantText()).toContain(workerText)
    expect(notices).toContain(`Pstack worker ${id}: complete.`)
  } finally {
    release.resolve()
    session.dispose()
    await fx.close()
  }
})

it('keeps background workers through tree navigation and notifies when workers are cancelled', async () => {
  const { fx, session, sessionManager, notices, release } = await slowWorkerSession()
  try {
    await session.prompt('Start the branch')
    const root = sessionManager.getLeafId()
    if (!root) throw new Error('Pi did not persist the first turn.')
    await session.prompt('PARENT_START WORKER_SLOW')
    const id = startedId(session.getLastAssistantText())
    const leaf = sessionManager.getLeafId()
    if (!leaf) throw new Error('Pi did not persist the delegate turn.')
    expect((await session.navigateTree(root, { summarize: false })).cancelled).toBe(false)
    expect((await session.navigateTree(leaf, { summarize: false })).cancelled).toBe(false)
    release.resolve()
    await session.prompt(`PARENT_WAIT ${id}`)
    expect(session.getLastAssistantText()).toContain(`${id} complete`)
    release.hold()
    await session.prompt('PARENT_START WORKER_SLOW')
    const cancelled = startedId(session.getLastAssistantText())
    await session.prompt(`PARENT_CANCEL ${cancelled}`)
    expect(session.getLastAssistantText()).toContain(`${cancelled} cancelled`)
    expect(notices).toContain(`Pstack worker ${cancelled}: cancelled.`)
    await session.prompt('PARENT_START WORKER_SLOW')
    await session.reload()
    expect(notices).toContain('Pstack is cancelling 1 running worker(s) as the session ends.')
  } finally {
    release.resolve()
    session.dispose()
    await fx.close()
  }
})

it('removes the delegate directory when a worker cannot start', async () => {
  const fx = await fixture((request) => (messages(request).worker ? { text: workerText } : parent(request)))
  const { session } = await createFixtureSession(fx)
  try {
    await session.prompt('PARENT_START WORKER_FIRST')
    const id = startedId(session.getLastAssistantText())
    await session.prompt(`PARENT_WAIT ${id}`)
    const start = session.messages.find(
      (message) => message.role === 'toolResult' && message.toolName === 'pstack_delegate'
    )
    const details: unknown = start?.role === 'toolResult' ? start.details : undefined
    const file = details && typeof details === 'object' && 'file' in details ? String(details.file) : ''
    await rm(file)
    await session.prompt(`PARENT_RESUME ${id}`)
    expect(session.getLastAssistantText()).toContain('transcript is not reachable')
    expect(await readdir(dirname(dirname(file)))).toEqual([id])
  } finally {
    session.dispose()
    await fx.close()
  }
})
