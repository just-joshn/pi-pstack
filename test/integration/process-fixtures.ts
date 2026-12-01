import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { onTestFinished, vi } from 'vitest'

import { parseJson } from '../../src/lib/validation.ts'
import { hasErrorCode } from '../../src/internal/support.ts'
import type { Channel } from '../../src/internal/worker-guard.mjs'
import { type GuardIdentity, leasePath, processStart, receiptPath } from '../../src/internal/worker-lease.mjs'

/** Whether this OS has the process groups and sessions a guard is built on. Windows tests cover the portable parts. */
export const posix = process.platform !== 'win32'

export const guardId = 'worker-1-abc'
export const guardRun = 'run-1'

const FIRST_REAL_PID = 2

/** PIDs 0 and 1 would signal the caller's own group or init, and would make a missing PID look alive. */
function assertRealPid(pid: number) {
  if (!Number.isInteger(pid) || pid < FIRST_REAL_PID) throw new RangeError(`Not a process ID: ${pid}`)
}

/** Whether the kernel still has a process with this ID. Test oracle only; the product never signals a bare PID. */
export function alive(pid: number) {
  assertRealPid(pid)
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return !hasErrorCode(error, 'ESRCH')
  }
}

export function groupAlive(pgid: number) {
  assertRealPid(pgid)
  try {
    process.kill(-pgid, 0)
    return true
  } catch (error) {
    return !hasErrorCode(error, 'ESRCH')
  }
}

/** A scratch directory removed with the test. */
export async function scratch(prefix = 'pstack-guard-') {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  return dir
}

/** The file's content once it has any: a writer creates the file before it writes, so an empty file is not ready. */
export const waitForFile = (path: string) =>
  vi.waitFor(
    async () => {
      const text = await readFile(path, 'utf8')
      if (!text) throw new Error(`${path} is still empty`)
      return text
    },
    { timeout: 10_000, interval: 10 }
  )

/**
 * A stand-in for Pi: a leader that spawns a grandchild in the same process group and has both append to a log. Both
 * record their PID first, so a test can prove afterwards that neither survived.
 */
export function writerScript(dir: string, options: { ignoreTerm?: boolean; leaderExits?: boolean } = {}) {
  const pidFile = (name: string) => JSON.stringify(join(dir, `${name}.pid`))
  const log = JSON.stringify(join(dir, 'ticks.log'))
  const ignore = options.ignoreTerm ? "process.on('SIGTERM', () => {});" : ''
  const body = `${ignore}
    const fs = require('node:fs');
    fs.writeFileSync(PID, String(process.pid));
    setInterval(() => fs.appendFileSync(${log}, 'tick\\n'), 20);`
  const grandchild = body.replace('PID', pidFile('grandchild'))
  const leader = body.replace('PID', pidFile('leader'))
  const exit = options.leaderExits ? 'setTimeout(() => process.exit(0), 100);' : ''
  return `${leader}
    require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(grandchild)}], { stdio: 'ignore' });
    ${exit}`
}

export async function writerPids(dir: string) {
  const [leader, grandchild] = await Promise.all(
    ['leader', 'grandchild'].map(async (name) => Number(await waitForFile(join(dir, `${name}.pid`))))
  )
  return { leader: leader ?? 0, grandchild: grandchild ?? 0 }
}

/** A detached process group that outlives its caller until the test ends. */
export async function sleeper(options: { leaderExits?: boolean } = {}) {
  const dir = await scratch('pstack-sleeper-')
  const child = spawn(process.execPath, ['-e', writerScript(dir, options)], { detached: true, stdio: 'ignore' })
  const pgid = child.pid ?? 0
  onTestFinished(() => killGroup(pgid))
  const pids = await writerPids(dir)
  return { pgid, dir, ...pids, child }
}

/** macOS answers EPERM, not ESRCH, for a group whose only members are zombies awaiting their parent. */
export function killGroup(pgid: number) {
  try {
    process.kill(-pgid, 'SIGKILL')
  } catch (error) {
    if (!hasErrorCode(error, 'ESRCH') && !hasErrorCode(error, 'EPERM')) throw error
  }
}

export const identity = async (pid: number): Promise<GuardIdentity> => ({
  pid,
  start: (await processStart(pid)) ?? null
})

/** The identity of a guard that has since died, as a lease written by that guard would have recorded it. */
export async function deadGuard() {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
  const recorded = await identity(child.pid ?? 0)
  const exited = Promise.withResolvers<void>()
  child.once('exit', () => exited.resolve())
  child.kill('SIGKILL')
  await exited.promise
  return recorded
}

export const readReceipt = async (dir: string) =>
  parseJson(await readFile(receiptPath(dir, guardId, guardRun), 'utf8'), 'receipt')
export const readLease = async (dir: string) => parseJson(await readFile(leasePath(dir, guardId), 'utf8'), 'lease')

/** The supervisor's end of the lifetime pipe, driven by the test instead of by a real parent process. */
export function supervisor(connected = true) {
  const messages: ((message: unknown) => void)[] = []
  const lost: (() => void)[] = []
  const sent: Record<string, unknown>[] = []
  let open = connected
  const channel: Channel = {
    connected: () => open,
    send: async (message) => {
      sent.push(Object.fromEntries(Object.entries(message)))
    },
    onMessage: (listener) => void messages.push(listener),
    onLost: (listener) => void lost.push(listener),
    close: () => {
      open = false
      for (const listener of lost) listener()
    }
  }
  return {
    channel,
    sent,
    tell(message: unknown) {
      for (const listener of messages) listener(message)
    },
    disappear() {
      open = false
      for (const listener of lost) listener()
    }
  }
}
