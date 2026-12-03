import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { expect, test, vi } from 'vitest'

import { isRecord } from '../../src/lib/validation.ts'
import { fixture } from './fixture.ts'
import { type HostOptions, host, noRepository, readResult } from './host.ts'
import { flag } from './support.ts'

const startedShape = '{ background: { id: string }[] }'
const listedShape = '{ id: string; state: string }[]'

const settledEntry = (data: unknown) =>
  isRecord(data) &&
  Array.isArray(data.workers) &&
  data.workers.some((worker) => isRecord(worker) && worker.status !== 'queued')

async function startHeldWorker(options: HostOptions) {
  const release = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  const h = host({
    ...options,
    execute: async (bin, args, exec) => {
      if (bin === 'git') return noRepository
      await writeFile(join(flag(args, '--session-dir') ?? '', 'session.jsonl'), '{}')
      started.resolve()
      const stopped = Promise.withResolvers<void>()
      exec?.signal?.addEventListener('abort', () => stopped.reject(new Error('killed')), { once: true })
      await Promise.race([release.promise, stopped.promise])
      return { code: 0, stdout: 'owner report', stderr: '' }
    }
  })
  const response = await h.call('pstack_delegate', { mode: 'single', tasks: ['observe'], background: true })
  const [worker] = fixture(startedShape, readResult(response)).background
  assert(worker)
  await started.promise
  return { h, worker, finish: release.resolve }
}

test.each([
  { surface: 'TUI', mode: 'tui', notificationFails: false },
  { surface: 'JSON', mode: 'json', notificationFails: false },
  { surface: 'TUI with a closed notification channel', mode: 'tui', notificationFails: true }
] as const)(
  '$surface reports a failed background settlement once instead of rejecting',
  async ({ mode, notificationFails }) => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    try {
      const { h, worker, finish } = await startHeldWorker({
        mode,
        beforeAppend: (_type, data) => {
          if (settledEntry(data)) throw new Error('ENOSPC: session append failed')
        }
      })
      if (notificationFails)
        h.ctx.ui.notify = () => {
          throw new Error('notification channel closed')
        }
      finish()
      const reports = () =>
        mode === 'tui' && !notificationFails ? h.notifications : stderr.mock.calls.map(([chunk]) => String(chunk))
      await vi.waitFor(() => expect(reports()).toHaveLength(1))
      expect(reports()[0]).toContain('ENOSPC: session append failed')
      expect(reports()[0]).toContain('pstack_workers')
      expect(reports()[0]?.includes('notification channel closed')).toBe(notificationFails)
      expect(h.messages).toStrictEqual([])
      expect(h.entries.filter((entry) => settledEntry(entry.data))).toStrictEqual([])
      expect(readResult(await h.call('pstack_workers', { action: 'wait', id: worker.id }))).toMatchObject({
        id: worker.id,
        state: 'done'
      })
    } finally {
      stderr.mockRestore()
    }
  }
)

test('a background batch that settles after session shutdown leaves the old session untouched', async () => {
  const { h, worker } = await startHeldWorker({})
  const recorded = h.entries.length
  h.ctx.sessionManager.getBranch = () => {
    throw new Error('This extension ctx is stale after session replacement or reload.')
  }
  await h.emit('session_shutdown')
  const listed = fixture(listedShape, readResult(await h.call('pstack_workers', { action: 'list' })))
  expect(listed).toEqual([expect.objectContaining({ id: worker.id, state: 'stopped' })])
  expect(h.entries).toHaveLength(recorded)
  expect(h.messages).toStrictEqual([])
  expect(h.notifications).toStrictEqual([])
})
