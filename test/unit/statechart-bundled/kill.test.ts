import type * as childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest'

import { killGroup } from '../../../src/skills/statechart/scripts/kill.ts'

const spawnMock = vi.hoisted(() => vi.fn())

const MISSING_GROUP_PID = 4_000_000
const WINDOWS_PID = 42
const BROKEN_TASKKILL_PID = 7

vi.mock('node:child_process', async (original) => {
  const actual = await original<typeof childProcess>()
  return { ...actual, spawn: spawnMock }
})

const usePlatform = (name: NodeJS.Platform) => {
  const original = process.platform
  Object.defineProperty(process, 'platform', { value: name, configurable: true })
  return () => Object.defineProperty(process, 'platform', { value: original, configurable: true })
}

afterEach(() => spawnMock.mockReset())

describe('killGroup', () => {
  test('terminates a detached worker on the host platform', async () => {
    const actual = await vi.importActual<typeof childProcess>('node:child_process')
    spawnMock.mockImplementation(actual.spawn)
    const child = actual.spawn(process.execPath, ['-e', 'setInterval(() => undefined, 1_000)'], {
      detached: true,
      stdio: 'ignore'
    })
    onTestFinished(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    })
    const pid = child.pid
    if (pid === undefined) throw new Error('the worker did not start')
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
      child.once('exit', (code, signal) => resolve({ code, signal }))
    )
    await killGroup(pid)
    const { code, signal } = await exited
    expect(process.platform === 'win32' ? code !== 0 : signal === 'SIGKILL').toBe(true)
  })

  test('resolves when the POSIX group is already gone', async () => {
    const restore = usePlatform('linux')
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('no such process'), { code: 'ESRCH' })
    })
    try {
      await expect(killGroup(MISSING_GROUP_PID)).resolves.toBeUndefined()
      expect(kill).toHaveBeenCalledWith(-MISSING_GROUP_PID, 'SIGKILL')
    } finally {
      kill.mockRestore()
      restore()
    }
  })

  test('asks taskkill to end the tree on Windows', async () => {
    const restore = usePlatform('win32')
    try {
      const taskkill = new EventEmitter()
      spawnMock.mockReturnValue(taskkill)
      const done = killGroup(WINDOWS_PID)
      taskkill.emit('exit', 0, null)
      await expect(done).resolves.toBeUndefined()
      expect(spawnMock).toHaveBeenCalledWith('taskkill', ['/pid', String(WINDOWS_PID), '/t', '/f'], { stdio: 'ignore' })
    } finally {
      restore()
    }
  })

  test('resolves when taskkill cannot start on Windows', async () => {
    const restore = usePlatform('win32')
    try {
      const taskkill = new EventEmitter()
      spawnMock.mockReturnValue(taskkill)
      const done = killGroup(BROKEN_TASKKILL_PID)
      taskkill.emit('error', new Error('spawn taskkill ENOENT'))
      await expect(done).resolves.toBeUndefined()
    } finally {
      restore()
    }
  })
})
