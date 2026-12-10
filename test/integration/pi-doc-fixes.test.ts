import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { withFileMutationQueue } from '@earendil-works/pi-coding-agent'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { OUTPUT_LIMIT_NOTE } from '../../src/output.ts'
import { resolveAttachmentPath } from '../../src/paths.ts'
import { readonlyCommandProblem } from '../../src/readonly-gate.ts'
import { buildChildArgs } from '../../src/task-runner.ts'
import { createTaskWorktree } from '../../src/worktree.ts'
import { createExtensionHarness, extractFirstText, type MockModel } from '../helpers/mock-pi.ts'
import { ROOT } from '../helpers/pi-runtime.ts'

// Each test proves a requirement from the pinned Pi docs, named by its parity/pi-doc-compliance.json ID.

const MAX_OUTPUT_BYTES = 51_200
const MANY = 3_000
const LONG = 2_000
const QUESTIONS = 10
const TODOS = 100

const queued = vi.hoisted((): string[] => [])

vi.mock('@earendil-works/pi-coding-agent', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@earendil-works/pi-coding-agent')>()
  return {
    ...actual,
    withFileMutationQueue: <T>(path: string, fn: () => Promise<T>) => {
      queued.push(path)
      return actual.withFileMutationQueue(path, fn)
    }
  }
})

afterEach(() => {
  vi.unstubAllEnvs()
})

function bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8')
}

describe('output truncation', () => {
  it('[DOC-TOOL-8] bounds pstack_models, pstack_todo, and pstack_ask output and says it was truncated', async () => {
    const h = createExtensionHarness(ROOT)
    const models: MockModel[] = Array.from({ length: MANY }, (_, i) => ({
      provider: 'p',
      id: `m-${i}`,
      reasoning: false
    }))
    const list = extractFirstText(
      await h.tools.get('pstack_models')?.execute('m', { action: 'list' }, undefined, undefined, h.makeCtx({ models }))
    )
    const todos = Array.from({ length: TODOS }, (_, i) => ({
      id: String(i),
      content: 'x'.repeat(LONG),
      status: 'pending'
    }))
    const todo = extractFirstText(
      await h.tools.get('pstack_todo')?.execute('t', { action: 'set', todos }, undefined, undefined, h.makeCtx())
    )
    const questions = Array.from({ length: QUESTIONS }, (_, i) => ({ id: `q${i}`, prompt: 'p', options: [] }))
    for (let i = 0; i < QUESTIONS; i += 1) {
      h.selectQueue.push('Other (type custom answer)')
      h.inputQueue.push('y'.repeat(LONG * QUESTIONS))
    }
    const ask = extractFirstText(
      await h.tools.get('pstack_ask')?.execute('a', { questions }, undefined, undefined, h.makeCtx())
    )
    for (const text of [list, todo, ask]) {
      expect(bytes(text)).toBeLessThan(MAX_OUTPUT_BYTES + LONG)
      expect(text).toContain('[Output truncated.')
    }
  })

  it('[DOC-TOOL-9B] states the truncation limits in every tool description', () => {
    const h = createExtensionHarness(ROOT)
    for (const tool of h.tools.values()) {
      expect(tool.description, tool.name).toContain('Output is truncated to 50KB or 2000 lines.')
    }
    expect(OUTPUT_LIMIT_NOTE).toBe('Output is truncated to 50KB or 2000 lines.')
  })
})

describe('tool schemas', () => {
  it('[DOC-TOOL-18] uses plain string enums, never anyOf/const unions', () => {
    const h = createExtensionHarness(ROOT)
    for (const tool of h.tools.values()) expect(JSON.stringify(tool.parameters), tool.name).not.toContain('anyOf')
    expect(JSON.stringify(h.tools.get('pstack_task_status')?.parameters)).toContain(
      '"enum":["list","get","wait","stop"]'
    )
  })

  it('[DOC-TOOL-14] accepts a leading @ on attachment paths', () => {
    expect(resolveAttachmentPath(ROOT, '@README.md')).toBe(join(ROOT, 'README.md'))
  })
})

describe('models and trust', () => {
  it('[DOC-MODEL-1] lists only the session-scoped models when a scope is set', async () => {
    const h = createExtensionHarness(ROOT)
    const scoped: MockModel[] = [{ provider: 'anthropic', id: 'claude-opus-5-5', reasoning: true }]
    const text = extractFirstText(
      await h.tools.get('pstack_models')?.execute('m', { action: 'list' }, undefined, undefined, h.makeCtx({ scoped }))
    )
    expect(text).toContain('Available Pi models (1):')
    expect(text).not.toContain('gemini-4-neon')
  })

  it('[DOC-SEC-4] passes the parent project-trust decision to the child', () => {
    const spec = { brief: 'b', cwd: '/w', sessionDir: '/s', sessionId: 'i', readonly: false, systemPrompt: 's' }
    expect(buildChildArgs({ ...spec, trusted: true })).toContain('--approve')
    expect(buildChildArgs({ ...spec, trusted: false })).toContain('--no-approve')
  })

  it('[DOC-SEC-8] the read-only gate refuses commands that write files or run programs', () => {
    expect(readonlyCommandProblem('uniq README.md out.txt')).toBe('`uniq` is not on the read-only command list')
    expect(readonlyCommandProblem('file -C -m x')).toBe('`file` is not on the read-only command list')
    expect(readonlyCommandProblem('rg --hostname-bin ./x foo')).toBe(
      '`rg --hostname-bin` can write files or run programs'
    )
    expect(readonlyCommandProblem('sort --compress-program=sh f')).toBe(
      '`sort --compress-program=sh` can write files or run programs'
    )
  })
})

describe('file mutation and cancellation', () => {
  it('[DOC-TOOL-15] writes the rule through the file mutation queue', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pstack-queue-'))
    try {
      vi.stubEnv('PI_CODING_AGENT_DIR', dir)
      const path = join(dir, 'rules', 'pstack-models.md')
      const h = createExtensionHarness(ROOT)
      let release: () => void = () => undefined
      let held: Promise<void> = Promise.resolve()
      // Wait until the holder runs inside the queue, so release() below reaches it.
      await new Promise<void>((entered) => {
        held = withFileMutationQueue(
          path,
          () =>
            new Promise<void>((done) => {
              release = done
              entered()
            })
        )
      })
      const roles = [{ role: 'bug-fix', values: ['auto'] }]
      const write = h.tools
        .get('pstack_models')
        ?.execute('w', { action: 'write', budget: 'small', roles }, undefined, undefined, h.makeCtx())
      // The holder and the tool's write both entered the queue for this path; the write waits behind the holder.
      await vi.waitFor(() => expect(queued.filter((p) => p === path)).toHaveLength(2))
      await expect(readFile(path, 'utf8')).rejects.toThrow(/ENOENT/)
      release()
      await held
      await write
      expect(await readFile(path, 'utf8')).toContain('bug-fix: auto')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('[DOC-TOOL-21] stops creating a worktree when the tool call is aborted', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pstack-abort-'))
    try {
      vi.stubEnv('PI_CODING_AGENT_DIR', dir)
      const aborted = AbortSignal.abort()
      await expect(createTaskWorktree(ROOT, 'pstack/abcdefabcdef', 'HEAD', aborted)).rejects.toThrow(/abort/i)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
