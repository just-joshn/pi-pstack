import { beforeEach, expect, test, vi } from 'vitest'

import { groupExists, groupStatus, guardStatus, processStart } from '../../src/internal/worker-lease.mjs'

const execFileMock = vi.hoisted(() => vi.fn())
const proc = vi.hoisted(() => ({ stat: new Map<string, string>() }))
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execFile: execFileMock
}))
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    readFile: (...args: Parameters<typeof actual.readFile>) => {
      const [path] = args
      if (typeof path !== 'string' || !path.startsWith('/proc/')) return actual.readFile(...args)
      const text = proc.stat.get(path)
      return text === undefined
        ? Promise.reject(Object.assign(new Error('no /proc'), { code: 'ENOENT' }))
        : Promise.resolve(text)
    }
  }
})

beforeEach(() => proc.stat.clear())

const pid = 4301
const pgid = 4302

function kernel(present: { pids?: number[]; groups?: number[]; eperm?: number[] }) {
  vi.spyOn(process, 'kill').mockImplementation((target, signal) => {
    if (signal !== 0) throw new Error('an existence probe must not deliver a signal')
    const group = target < 0
    const id = Math.abs(target)
    if (present.eperm?.includes(id)) throw Object.assign(new Error('not permitted'), { code: 'EPERM' })
    if (!(group ? present.groups : present.pids)?.includes(id))
      throw Object.assign(new Error('no such process'), { code: 'ESRCH' })
    return true
  })
}
const ps = (stdout: string) =>
  execFileMock.mockImplementation((_file, _args, _options, done: (error: Error | null, value: object) => void) =>
    done(null, { stdout, stderr: '' })
  )
const psFails = (code: number | string) =>
  execFileMock.mockImplementation((_file, _args, _options, done: (error: Error) => void) =>
    done(Object.assign(new Error('ps failed'), { code }))
  )
function onPlatform(name: NodeJS.Platform) {
  const saved = Object.getOwnPropertyDescriptor(process, 'platform')
  Object.defineProperty(process, 'platform', { value: name, configurable: true })
  return () => {
    if (saved) Object.defineProperty(process, 'platform', saved)
  }
}
const procStat = (id: number, startTicks: string) => {
  const fields = Array.from({ length: 19 }, (_unused, i) => (i === 0 ? 'S' : String(i)))
  proc.stat.set(`/proc/${id}/stat`, `${id} (worker (with) parens) ${fields.join(' ')} ${startTicks} 0 0`)
}

test('on Linux a start time is read from /proc, after the command name that may itself contain parentheses', async () => {
  const restore = onPlatform('linux')
  try {
    kernel({ pids: [pid] })
    procStat(pid, '123456')
    expect(await processStart(pid)).toStrictEqual({ status: 'found', token: 'proc:123456' })
    expect(execFileMock).not.toHaveBeenCalled()
  } finally {
    restore()
  }
})

test('without a readable /proc, or on another OS, the start time comes from ps with a fixed locale and arguments', async () => {
  kernel({ pids: [pid] })
  ps('Mon Nov 30 18:24:22 2026\n')
  for (const platform of ['linux', 'darwin'] as const) {
    const restore = onPlatform(platform)
    try {
      expect(await processStart(pid)).toStrictEqual({ status: 'found', token: 'ps:Mon Nov 30 18:24:22 2026' })
    } finally {
      restore()
    }
  }
  expect(execFileMock).toHaveBeenCalledWith(
    'ps',
    ['-o', 'lstart=', '-p', String(pid)],
    expect.objectContaining({ env: expect.objectContaining(Object.fromEntries([['LC_ALL', 'C']])) }),
    expect.any(Function)
  )
})

test('a missing process has no start time, and a host that cannot tell says so instead of guessing', async () => {
  kernel({ pids: [] })
  expect(await processStart(pid)).toStrictEqual({ status: 'gone' })
  expect(execFileMock).not.toHaveBeenCalled()

  const restore = onPlatform('darwin')
  try {
    kernel({ pids: [pid] })
    ps('  \n')
    expect(await processStart(pid)).toStrictEqual({ status: 'gone' })
    psFails(1)
    expect(await processStart(pid)).toStrictEqual({ status: 'gone' })
    psFails('ENOENT')
    expect(await processStart(pid)).toStrictEqual({ status: 'unknown' })
  } finally {
    restore()
  }
})

test('on Windows claims distinguish missing from live PIDs without POSIX start times', async () => {
  const restore = onPlatform('win32')
  try {
    kernel({ pids: [] })
    expect(await processStart(pid)).toStrictEqual({ status: 'gone' })
    kernel({ pids: [pid] })
    psFails(1)
    expect(await processStart(pid)).toStrictEqual({ status: 'unknown' })
    expect(await guardStatus({ pid, start: null })).toBe('alive')
    expect(await guardStatus({ pid, start: 'ps:recorded elsewhere' })).toBe('alive')
    expect(execFileMock).not.toHaveBeenCalled()
  } finally {
    restore()
  }
})

test('a guard is alive only while the process with its recorded start time exists', async () => {
  kernel({ pids: [] })
  expect(await guardStatus({ pid, start: 'ps:then' })).toBe('gone')

  const restore = onPlatform('darwin')
  try {
    kernel({ pids: [pid] })
    ps('then\n')
    expect(await guardStatus({ pid, start: 'ps:then' })).toBe('alive')
    expect(await guardStatus({ pid, start: 'ps:earlier' })).toBe('gone')
    expect(await guardStatus({ pid, start: null })).toBe('alive')
    expect(await guardStatus({ pid, start: 'proc:1' })).toBe('alive')
    psFails('ENOENT')
    expect(await guardStatus({ pid, start: 'ps:then' })).toBe('alive')
    psFails(1)
    expect(await guardStatus({ pid, start: 'ps:then' })).toBe('gone')
  } finally {
    restore()
  }
})

test('a POSIX process group is alive while it has members and its recorded leader distinguishes a reused ID', async () => {
  const restore = onPlatform('darwin')
  try {
    kernel({ groups: [] })
    expect(await groupStatus({ pgid, start: 'ps:then' })).toBe('gone')

    kernel({ groups: [pgid], pids: [pgid] })
    ps('then\n')
    expect(await groupStatus({ pgid, start: 'ps:then' })).toBe('alive')
    expect(await groupStatus({ pgid, start: 'ps:another' })).toBe('gone')
    expect(await groupStatus({ pgid, start: null })).toBe('alive')

    kernel({ groups: [pgid], pids: [] })
    expect(await groupStatus({ pgid, start: 'ps:then' })).toBe('alive')
  } finally {
    restore()
  }
})

test('a group that answers EPERM has members this user cannot signal, which still counts as populated', () => {
  kernel({ eperm: [pgid] })
  expect(groupExists(pgid)).toBe(true)
  kernel({ groups: [] })
  expect(groupExists(pgid)).toBe(false)
})
