import type { Stats } from 'node:fs'
import { open, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { expect, test, vi } from 'vitest'

import { atomicWrite, readBoundedJson } from '../../src/lib/fs.ts'
import { scratch } from './support.ts'

vi.mock('node:fs/promises', { spy: true })

const body = '{"workers":3}'
const bound = { maxBytes: 1024, label: 'worker config' }
const ownerUid = 501

async function withStats(
  path: string,
  changes: Partial<Pick<Stats, 'size' | 'uid' | 'mode'>>,
  check: () => PromiseLike<void>
) {
  const file = await open(path, 'r')
  try {
    const stats = Object.assign(await file.stat(), changes)
    vi.spyOn(file, 'stat').mockResolvedValueOnce(stats)
    vi.mocked(open).mockResolvedValueOnce(file)
    await check()
  } finally {
    if (file.fd !== -1) await file.close()
  }
}

test.each([undefined, 'worker config grew'])('a bounded JSON read rejects growth with message %s', async (message) => {
  const path = join(await scratch(), 'config.json')
  await writeFile(path, body)
  const options = { ...bound, ...(message && { changedError: message }) }

  await withStats(path, { size: 4 }, () =>
    expect(readBoundedJson(path, options)).rejects.toThrow(message ?? 'worker config changed while being read')
  )
  await expect(readBoundedJson(path, options)).resolves.toStrictEqual({ workers: 3 })
})

test('an owner-only JSON read refuses other owners and group-writable files', async () => {
  const path = join(await scratch(), 'config.json')
  await writeFile(path, body)
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')
  const getuid = Reflect.getOwnPropertyDescriptor(process, 'getuid')
  Object.defineProperty(process, 'platform', { value: 'linux', configurable: true })
  Object.defineProperty(process, 'getuid', { value: () => ownerUid, configurable: true })
  const options = { ...bound, ownerOnly: true }
  try {
    await withStats(path, { mode: 0o100600, uid: 502 }, () =>
      expect(readBoundedJson(path, options)).rejects.toThrow('must be owned by the user running Pi')
    )
    await withStats(path, { mode: 0o100620, uid: ownerUid }, () =>
      expect(readBoundedJson(path, options)).rejects.toThrow('must not be writable by group or others')
    )
    await withStats(path, { mode: 0o100600, uid: ownerUid }, () =>
      expect(readBoundedJson(path, options)).resolves.toStrictEqual({ workers: 3 })
    )
  } finally {
    if (platform) Object.defineProperty(process, 'platform', platform)
    if (getuid === undefined) Reflect.deleteProperty(process, 'getuid')
    else Object.defineProperty(process, 'getuid', getuid)
  }
})

test('a failed atomic replacement preserves the old data and reports both errors if cleanup also fails', async () => {
  const path = join(await scratch(), 'state.json')
  await writeFile(path, 'old')
  const writeError = new Error('replacement denied')
  const cleanupError = new Error('cleanup denied')
  vi.mocked(rename).mockRejectedValueOnce(writeError)
  vi.mocked(rm).mockRejectedValueOnce(cleanupError)

  await expect(atomicWrite(path, 'new')).rejects.toMatchObject({
    cause: writeError,
    errors: [writeError, cleanupError]
  })
  expect(await readFile(path, 'utf8')).toBe('old')
})
