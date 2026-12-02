import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

import { expect, test, vi } from 'vitest'

import { backgroundWorkers } from '../../src/internal/background.ts'
import { host, noRepository, readResult } from './host.ts'
import { flag } from './support.ts'

const settleDelayMs = 20
const settle = () => new Promise((resolve) => setTimeout(resolve, settleDelayMs))

test.each(['background', 'foreground'] as const)(
  'a failed %s admission callback settles every worker and lets the same IDs be queued again',
  async (mode) => {
    const workers = backgroundWorkers()
    const dir = host().artifacts
    const ids = ['worker-one', 'worker-two']
    const ran: string[] = []
    const run = async (id: string) => {
      ran.push(id)
    }
    const settled = vi.fn()
    const admit = async (onAdmitted: () => void) => {
      if (mode === 'foreground') {
        await workers.foreground(dir, ids, 1, run, { onAdmitted, onSettled: settled })
        return
      }
      const jobs = ids.map((id) => ({ id, run: () => run(id) }))
      await (await workers.start(dir, jobs, 1, onAdmitted)).done
    }

    await expect(
      admit(() => {
        throw new Error('journal is read-only')
      })
    ).rejects.toThrow('journal is read-only')

    for (const id of ids) {
      expect(workers.state(id)).toBeUndefined()
      expect(JSON.parse(await readFile(join(dir, `${id}.status.json`), 'utf8'))).toMatchObject({
        state: 'stopped',
        error: 'journal is read-only'
      })
    }
    expect(workers.summary()).toStrictEqual([])
    expect(settled).not.toHaveBeenCalled()
    expect(ran).toStrictEqual([])

    const announced = vi.fn()
    await admit(announced)
    expect(announced).toHaveBeenCalledOnce()
    expect(ran).toStrictEqual(ids)
  }
)

test.each(['background', 'foreground'] as const)(
  'a %s delegate whose journal write fails runs nothing, wakes nobody, and lists its workers stopped',
  async (mode) => {
    const executed: string[] = []
    const h = host({
      execute: async (bin, args) => {
        if (bin === 'git') return noRepository
        executed.push(flag(args, '--session-id') ?? '')
        return { code: 0, stdout: 'report', stderr: '' }
      }
    })
    vi.spyOn(h.entries, 'push').mockImplementationOnce(() => {
      throw new Error('session journal is read-only')
    })
    await expect(
      h.call('pstack_delegate', {
        mode: 'single',
        tasks: ['observe'],
        readOnly: true,
        background: mode === 'background'
      })
    ).rejects.toThrow('session journal is read-only')
    await settle()

    const rows = readResult(await h.call('pstack_workers', { action: 'list' }))
    expect(rows).toStrictEqual([expect.objectContaining({ state: 'stopped', error: 'session journal is read-only' })])
    expect(executed).toStrictEqual([])
    expect(h.messages).toStrictEqual([])
    expect(h.entries).toStrictEqual([])
  }
)
