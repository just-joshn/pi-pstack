import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { mkdir, open, rename, rm } from 'node:fs/promises'
import { dirname } from 'node:path'

import { hasErrorCode, parseJson } from './validation.ts'

const GROUP_OR_OTHER_WRITE = 0o022
const PRIVATE_FILE_MODE = 0o600

export async function atomicWrite(path: string, data: string) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const temporary = `${path}.${randomUUID()}.tmp`
  const file = await open(temporary, 'wx', PRIVATE_FILE_MODE)
  try {
    try {
      await file.writeFile(data)
    } finally {
      await file.close()
    }
    await rename(temporary, path)
  } catch (error) {
    try {
      await rm(temporary, { force: true })
    } catch (cleanupError: unknown) {
      throw new AggregateError([error, cleanupError], 'Atomic write and cleanup failed', {
        cause: error
      })
    }
    throw error
  }
}

export interface BoundedJsonOptions {
  maxBytes: number
  label: string
  optional?: boolean
  ownerOnly?: boolean
  sizeError?: string
  changedError?: string
}

export async function readBoundedJson(path: string, options: BoundedJsonOptions): Promise<unknown> {
  let file: Awaited<ReturnType<typeof open>>
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK)
  } catch (error) {
    if (options.optional && hasErrorCode(error, 'ENOENT')) return undefined
    throw error
  }
  try {
    const info = await file.stat()
    if (!info.isFile() || info.size > options.maxBytes) {
      throw new Error(options.sizeError ?? `${path} must be a regular file of at most ${options.maxBytes} bytes`)
    }
    if (options.ownerOnly && process.platform !== 'win32') {
      if (info.uid !== process.getuid?.()) throw new Error(`${path} must be owned by the user running Pi`)
      if (info.mode & GROUP_OR_OTHER_WRITE) throw new Error(`${path} must not be writable by group or others`)
    }
    const buffer = Buffer.alloc(info.size + 1)
    let total = 0
    while (total < buffer.length) {
      const { bytesRead } = await file.read(buffer, total, buffer.length - total, total)
      if (!bytesRead) return parseJson(buffer.subarray(0, total).toString('utf8'), options.label)
      total += bytesRead
    }
    throw new Error(options.changedError ?? `${options.label} changed while being read`)
  } finally {
    await file.close()
  }
}
