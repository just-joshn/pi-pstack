import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, test, vi } from 'vitest'

import { cleanUp, janitorMain } from '../../../skills/statechart/scripts/janitor.ts'

const usePlatform = (name: NodeJS.Platform) => {
  const original = process.platform
  Object.defineProperty(process, 'platform', { value: name, configurable: true })
  return () => Object.defineProperty(process, 'platform', { value: original, configurable: true })
}

const GROUP_PID = 101
const WINDOWS_PID = 102
const RUNNING_PID = 103
const LINUX_PID = 104
const JANITOR_PID = 4321
const CLOSED_PIPE_PID = 5555

const dirs: string[] = []

const tempDir = (name: string) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `statechart-janitor-${name}-`))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

describe('cleanUp', () => {
  test('kills the worker group and removes the folders it was given', async () => {
    const stage = tempDir('stage')
    const work = tempDir('work')
    const kill = vi.fn(async () => undefined)
    await cleanUp(GROUP_PID, [stage, work], 'exited\n', kill)
    expect(kill.mock.calls).toStrictEqual(process.platform === 'win32' ? [] : [[GROUP_PID]])
    expect(fs.existsSync(stage)).toBe(false)
    expect(fs.existsSync(work)).toBe(false)
  })

  test('kills a worker that has not exited, and leaves nothing behind on Windows', async () => {
    const restore = usePlatform('win32')
    try {
      const stage = tempDir('stage-win')
      const kill = vi.fn(async () => undefined)
      await cleanUp(WINDOWS_PID, [stage], 'exited\n', kill)
      expect(kill).not.toHaveBeenCalled()
      await cleanUp(RUNNING_PID, [stage], '', kill)
      expect(kill).toHaveBeenCalledWith(RUNNING_PID)
    } finally {
      restore()
    }
  })

  test('kills the group on platforms where it outlives the worker', async () => {
    const restore = usePlatform('linux')
    try {
      const kill = vi.fn(async () => undefined)
      await cleanUp(LINUX_PID, [], 'exited\n', kill)
      expect(kill).toHaveBeenCalledWith(LINUX_PID)
    } finally {
      restore()
    }
  })

  test('still removes all folders when killing the worker group fails', async () => {
    const stage = tempDir('kill-fail-stage')
    const work = tempDir('kill-fail-work')
    const eperm = Object.assign(new Error('operation not permitted'), { code: 'EPERM' })
    const kill = vi.fn(async () => {
      throw eperm
    })
    await expect(cleanUp(GROUP_PID, [stage, work], '', kill)).rejects.toThrow(eperm)
    expect(kill).toHaveBeenCalledWith(GROUP_PID)
    expect(fs.existsSync(stage)).toBe(false)
    expect(fs.existsSync(work)).toBe(false)
  })
})

describe('janitorMain', () => {
  test('waits for the parent to report the worker, then cleans up', async () => {
    const stage = tempDir('main')
    const kill = vi.fn(async () => undefined)
    const stdin = new PassThrough()
    const running = janitorMain([String(JANITOR_PID), stage], stdin, kill)
    stdin.write('exited\n')
    stdin.end()
    await expect(running).resolves.toBeUndefined()
    expect(kill.mock.calls).toStrictEqual(process.platform === 'win32' ? [] : [[JANITOR_PID]])
    expect(fs.existsSync(stage)).toBe(false)
  })

  test('still cleans up when reading its input closes prematurely', async () => {
    const stage = tempDir('broken')
    const kill = vi.fn(async () => undefined)
    const stdin = new PassThrough()
    const running = janitorMain([String(CLOSED_PIPE_PID), stage], stdin, kill)
    stdin.destroy()
    await expect(running).resolves.toBeUndefined()
    expect(kill).toHaveBeenCalledWith(CLOSED_PIPE_PID)
    expect(fs.existsSync(stage)).toBe(false)
  })

  test('attempts cleanup and reports unexpected stdin errors', async () => {
    const stage = tempDir('unexpected')
    const work = tempDir('unexpected-work')
    const kill = vi.fn(async () => undefined)
    const stdin = new PassThrough()
    const running = janitorMain([String(CLOSED_PIPE_PID), stage, work], stdin, kill)
    stdin.destroy(new Error('unexpected stream failure'))
    await expect(running).rejects.toThrow('unexpected stream failure')
    expect(kill).toHaveBeenCalledWith(CLOSED_PIPE_PID)
    expect(fs.existsSync(stage)).toBe(false)
    expect(fs.existsSync(work)).toBe(false)
  })

  test('preserves the stdin error when kill also fails during cleanup', async () => {
    const stage = tempDir('unexpected-kill-fail')
    const kill = vi.fn(async () => {
      throw new Error('kill EPERM')
    })
    const stdin = new PassThrough()
    const running = janitorMain([String(CLOSED_PIPE_PID), stage], stdin, kill)
    stdin.destroy(new Error('unexpected stream failure'))
    await expect(running).rejects.toThrow('unexpected stream failure')
    expect(kill).toHaveBeenCalledWith(CLOSED_PIPE_PID)
    expect(fs.existsSync(stage)).toBe(false)
  })
})
