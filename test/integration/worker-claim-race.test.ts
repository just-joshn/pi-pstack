import type * as Files from 'node:fs/promises'
import { access } from 'node:fs/promises'
import { join } from 'node:path'

import { expect, test, vi } from 'vitest'

import { main } from '../../src/internal/worker-guard.mjs'
import { assertWriterSettled, settleWriter, type WriterTarget } from '../../src/internal/worker-recovery.ts'
import type * as LeaseModule from '../../src/internal/worker-lease.mjs'
import { receiptPath } from '../../src/internal/worker-lease.mjs'
import { alive, guardId, posix, scratch, supervisor, writerPids, writerScript } from './process-fixtures.ts'

interface World {
  failReceipts: boolean
  reached: (() => void) | undefined
  hold: Promise<void> | undefined
}
const world = vi.hoisted((): World => ({ failReceipts: false, reached: undefined, hold: undefined }))
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof Files>()
  return {
    ...actual,
    link: (...args: Parameters<typeof actual.link>) =>
      world.failReceipts && String(args[1]).endsWith('.receipt.json')
        ? Promise.reject(Object.assign(new Error('read-only file system'), { code: 'EROFS' }))
        : actual.link(...args)
  }
})
vi.mock('../../src/internal/worker-lease.mjs', async (importOriginal) => ({
  ...(await importOriginal<typeof LeaseModule>()),
  guardStatus: async () => 'gone',
  groupStatus: async () => {
    const { reached, hold } = world
    world.reached = undefined
    world.hold = undefined
    reached?.()
    await hold
    return 'gone'
  }
}))

const id = guardId
const target = (dir: string): WriterTarget => ({ dir, id, sessionDir: join(dir, id), saved: 'running' })
const guardArgs = (dir: string, run: string, script: string) => [
  '--dir',
  dir,
  '--id',
  id,
  '--run',
  run,
  '--',
  process.execPath,
  '-e',
  script
]

if (posix) {
  test('a stale verifier of an earlier run cannot free the claim of the run that replaced it', async () => {
    const dir = await scratch()
    vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    world.failReceipts = true
    expect(await main(guardArgs(dir, 'run-a', '1'), supervisor().channel)).toBe(0)
    world.failReceipts = false
    await expect(access(receiptPath(dir, id, 'run-a'))).rejects.toMatchObject({ code: 'ENOENT' })

    const parked = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    world.reached = parked.resolve
    world.hold = resume.promise
    const stale = assertWriterSettled(target(dir))
    await parked.promise

    await settleWriter(target(dir))
    const owner = supervisor()
    const second = main(guardArgs(dir, 'run-b', writerScript(dir)), owner.channel)
    const { leader } = await writerPids(dir)
    try {
      resume.resolve()
      await stale

      const marker = join(dir, 'third-writer')
      const third = main(
        guardArgs(dir, 'run-c', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, '')`),
        supervisor().channel
      )
      await expect(third).rejects.toMatchObject({ code: 'EEXIST' })
      await expect(access(marker)).rejects.toMatchObject({ code: 'ENOENT' })
      expect(alive(leader)).toBe(true)
    } finally {
      resume.resolve()
      owner.tell({ type: 'kill' })
      await second
    }
  })
}
