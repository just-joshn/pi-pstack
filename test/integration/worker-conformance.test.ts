import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

import { expect, test, vi } from 'vitest'

import { delegated, fulfilled, host, model, noRepository } from './host.ts'
import { commit, git, repo } from './repo.ts'
import { flag } from './support.ts'

// Load after the fake host registers the subprocess mock.
const { workerArgs } = await import('../../src/internal/delegate.ts')

test('a read-only verification with an explicit SHA reads that detached revision, not the current checkout', async () => {
  const cwd = await repo()
  const base = (await git(cwd, 'rev-parse', 'HEAD')).trim()
  await commit(cwd, 'new current commit')
  const h = host({
    cwd,
    realGit: true,
    execute: async (_bin, args, options) => {
      assert(options?.cwd)
      expect(options.cwd).not.toBe(cwd)
      expect((await git(options.cwd, 'rev-parse', 'HEAD')).trim()).toBe(base)
      expect(flag(args, '--tools')).toBe('read,grep,find,ls')
      return { code: 0, stdout: 'checked the pinned version', stderr: '' }
    }
  })
  const value = fulfilled(
    delegated(
      await h.call('pstack_delegate', {
        mode: 'single',
        role: 'general-purpose',
        tasks: ['verify the pinned revision'],
        readOnly: true,
        base
      })
    ).outputs
  )
  expect(value.base).toBe(base)
  const record = JSON.parse(await readFile(join(value.sessionDir, 'worker.json'), 'utf8'))
  expect(record).toMatchObject({ role: 'general-purpose', base, branch: null })
})

test('writing Benny workers keep code tools but cannot load native MCP', () => {
  vi.stubEnv('PSTACK_BENNY_RUN', '1')
  const args = workerArgs({
    model: 'anthropic/claude',
    thinking: 'high',
    readOnly: false,
    sessionDir: '/fixture/workers/1',
    sessionId: 'worker-1',
    prompt: 'inspect the local app'
  })
  expect(args).toContain('--no-mcp')
  expect(args).not.toContain('builtin:mcp')
  expect(flag(args, '--tools')).toBe('read,grep,find,ls,bash,edit,write')
})

test('an inherited worker caps max and falls down, never up, to a supported thinking level', async () => {
  const used: string[] = []
  const h = host({
    thinking: 'max',
    execute: (bin, args) => {
      if (bin === 'git') return noRepository
      used.push(flag(args, '--thinking') ?? '')
      return { code: 0, stdout: 'proof', stderr: '' }
    }
  })
  const parent = { ...model('anthropic', 'claude'), thinkingLevelMap: { xhigh: null, max: 'max' } }
  h.ctx.model = parent
  h.ctx.modelRegistry.getAvailable = () => [parent]
  const result = await h.call('pstack_delegate', { mode: 'single', model: 'inherit-parent', tasks: ['look'] })
  expect(result.isError).toBe(false)
  expect(used).toStrictEqual(['high'])
})
