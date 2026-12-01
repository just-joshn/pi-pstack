import { spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

import { onTestFinished, vi } from 'vitest'

import { hasErrorCode, parseJson } from '../../src/lib/validation.ts'
import type { Channel } from '../../src/internal/worker-guard.mjs'
import { type GuardIdentity, leasePath, processStart, receiptPath } from '../../src/internal/worker-lease.mjs'
import { scratch as baseScratch } from './support.ts'

export const posix = process.platform !== 'win32'

export const guardId = 'worker-1-abc'
export const guardRun = 'run-1'

const FIRST_REAL_PID = 2

function assertRealPid(pid: number) {
  if (!Number.isInteger(pid) || pid < FIRST_REAL_PID) throw new RangeError(`Not a process ID: ${pid}`)
}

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

export const scratch = (prefix = 'pstack-guard-') => baseScratch(prefix)

export const waitForFile = (path: string) =>
  vi.waitFor(
    async () => {
      const text = await readFile(path, 'utf8')
      if (!text) throw new Error(`${path} is still empty`)
      return text
    },
    { timeout: 10_000, interval: 10 }
  )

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

export const startToken = async (pid: number): Promise<string | null> => {
  const start = await processStart(pid)
  return start.status === 'found' ? start.token : null
}

export const identity = async (pid: number): Promise<GuardIdentity> => ({
  pid,
  start: await startToken(pid)
})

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
export const readLease = async (dir: string) =>
  parseJson(await readFile(leasePath(dir, guardId, guardRun), 'utf8'), 'lease')

export function supervisor(connected = true) {
  const messages: ((message: unknown) => void)[] = []
  const lost: (() => void)[] = []
  const sent: Record<string, unknown>[] = []
  let open = connected
  const disappear = () => {
    open = false
    for (const listener of lost) listener()
  }
  const channel: Channel = {
    connected: () => open,
    send: async (message) => {
      sent.push(Object.fromEntries(Object.entries(message)))
    },
    onMessage: (listener) => void messages.push(listener),
    onLost: (listener) => void lost.push(listener),
    close: disappear
  }
  return {
    channel,
    sent,
    tell(message: unknown) {
      for (const listener of messages) listener(message)
    },
    disappear
  }
}
