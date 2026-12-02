import { ChildProcess } from 'node:child_process'

import { expect, test, vi } from 'vitest'

import { signalChildGroup } from '../../src/internal/process-io.ts'

const groupId = 4301

function unlaunchedChild(pid: number | undefined, kill: (signal: NodeJS.Signals) => boolean): ChildProcess {
  const child = new ChildProcess()
  Object.defineProperty(child, 'pid', { value: pid, configurable: true })
  child.kill = kill
  return child
}

function onPlatform(name: NodeJS.Platform) {
  const saved = Object.getOwnPropertyDescriptor(process, 'platform')
  Object.defineProperty(process, 'platform', { value: name, configurable: true })
  return () => {
    if (saved) Object.defineProperty(process, 'platform', saved)
  }
}

const failure = (code: string) => Object.assign(new Error(`signal failed: ${code}`), { code })

test('a POSIX host signals the whole group once and reports no caller error', () => {
  const restore = onPlatform('linux')
  try {
    const killGroup = vi.spyOn(process, 'kill').mockReturnValue(true)
    const killChild = vi.fn(() => true)
    const onSignalError = vi.fn()

    signalChildGroup(unlaunchedChild(groupId, killChild), 'SIGTERM', onSignalError)

    expect(killGroup).toHaveBeenCalledExactlyOnceWith(-groupId, 'SIGTERM')
    expect(killChild).not.toHaveBeenCalled()
    expect(onSignalError).not.toHaveBeenCalled()
  } finally {
    restore()
  }
})

test('a POSIX group signal that fails for another reason is reported to the caller', () => {
  const restore = onPlatform('darwin')
  try {
    vi.spyOn(process, 'kill').mockImplementation(() => {
      throw failure('EINVAL')
    })
    const killChild = vi.fn(() => true)
    const onSignalError = vi.fn()

    signalChildGroup(unlaunchedChild(groupId, killChild), 'SIGTERM', onSignalError)

    expect(onSignalError).toHaveBeenCalledOnce()
    expect(killChild).not.toHaveBeenCalled()
  } finally {
    restore()
  }
})

test('a child with no process ID is signalled directly instead of by group', () => {
  const restore = onPlatform('linux')
  try {
    const killGroup = vi.spyOn(process, 'kill').mockReturnValue(true)
    const killChild = vi.fn(() => true)
    const onSignalError = vi.fn()

    signalChildGroup(unlaunchedChild(undefined, killChild), 'SIGTERM', onSignalError)

    expect(killChild).toHaveBeenCalledExactlyOnceWith('SIGTERM')
    expect(killGroup).not.toHaveBeenCalled()
    expect(onSignalError).not.toHaveBeenCalled()
  } finally {
    restore()
  }
})

test('on Windows a missing process is ignored when signalling the child directly', () => {
  const restore = onPlatform('win32')
  try {
    const killGroup = vi.spyOn(process, 'kill').mockReturnValue(true)
    const killChild = vi.fn((): boolean => {
      throw failure('ESRCH')
    })
    const onSignalError = vi.fn()

    signalChildGroup(unlaunchedChild(groupId, killChild), 'SIGTERM', onSignalError)

    expect(killChild).toHaveBeenCalledExactlyOnceWith('SIGTERM')
    expect(killGroup).not.toHaveBeenCalled()
    expect(onSignalError).not.toHaveBeenCalled()
  } finally {
    restore()
  }
})

test('an unexpected failure to signal the child directly is reported to the caller', () => {
  const restore = onPlatform('win32')
  try {
    vi.spyOn(process, 'kill').mockReturnValue(true)
    const killChild = vi.fn((): boolean => {
      throw failure('EPERM')
    })
    const onSignalError = vi.fn()

    signalChildGroup(unlaunchedChild(groupId, killChild), 'SIGTERM', onSignalError)

    expect(onSignalError).toHaveBeenCalledOnce()
  } finally {
    restore()
  }
})
