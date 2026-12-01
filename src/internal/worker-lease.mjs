/// <reference types="node" />
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { renameSync, rmSync, writeFileSync } from 'node:fs'
import { link, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'

/**
 * @typedef {{ pid: number, start: string | null }} GuardIdentity
 * @typedef {{ pgid: number, start: string | null }} GroupIdentity
 * @typedef {{
 *   v: 1,
 *   id: string,
 *   run: string,
 *   state: 'launching' | 'running',
 *   guard: GuardIdentity,
 *   group: GroupIdentity | null,
 *   at: string
 * }} Lease
 * @typedef {'exited' | 'cancelled' | 'supervisor-lost' | 'launch-failed' | 'recovered'} Outcome
 * @typedef {{
 *   v: 1,
 *   id: string,
 *   run: string,
 *   outcome: Outcome,
 *   exit: { code: number | null, signal: string | null } | null,
 *   by: 'guard' | 'recovery',
 *   at: string
 * }} Receipt
 */

const PRIVATE_FILE_MODE = 0o600
const PS_TIMEOUT_MS = 2000
/** Zero-based index of `starttime` after the command name in `/proc/<pid>/stat` (field 22, counted from field 3). */
const PROC_START_INDEX = 19
/** Process group IDs 0 and 1 mean "mine" and "everything" to kill(2); a persisted value must never reach them. */
export const FIRST_SIGNALLABLE_GROUP = 2
const TOKEN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/

/**
 * @param {unknown} value
 * @returns {value is string}
 */
export const isToken = (value) => typeof value === 'string' && TOKEN.test(value)

export const guardSupported = () => process.platform !== 'win32'

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
export const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Signal a process group. Returns undefined on success or when the group is already gone
 * (including macOS EPERM for zombie-only groups), or the unexpected error otherwise.
 * @param {number} pgid
 * @param {NodeJS.Signals} signal
 * @returns {unknown}
 */
export function signalGroup(pgid, signal) {
  try {
    process.kill(-pgid, signal)
    return undefined
  } catch (error) {
    // macOS answers EPERM, not ESRCH, for a group whose only members are zombies waiting to be reaped.
    if (isObject(error) && (error.code === 'ESRCH' || error.code === 'EPERM')) return undefined
    return error
  }
}
/**
 * @param {unknown} error
 * @param {string} code
 */
const hasCode = (error, code) => isObject(error) && error.code === code

/** @param {string} id */
function token(id) {
  if (!isToken(id)) throw Error('Invalid worker identifier')
  return id
}
/**
 * @param {string} dir
 * @param {string} id
 */
export const leasePath = (dir, id) => join(dir, `${token(id)}.guard.json`)
/**
 * @param {string} dir
 * @param {string} id
 * @param {string} run
 */
export const receiptPath = (dir, id, run) => join(dir, `${token(id)}.${token(run)}.receipt.json`)

/**
 * @param {string} dir
 * @param {Lease} lease
 */
export function writeLeaseSync(dir, lease) {
  const path = leasePath(dir, lease.id)
  const temporary = `${path}.${randomUUID()}.tmp`
  writeFileSync(temporary, JSON.stringify(lease), { mode: PRIVATE_FILE_MODE, flag: 'wx' })
  try {
    renameSync(temporary, path)
  } catch (error) {
    rmSync(temporary, { force: true })
    throw error
  }
}

/**
 * @param {string} dir
 * @param {Receipt} receipt
 */
export async function publishReceipt(dir, receipt) {
  const path = receiptPath(dir, receipt.id, receipt.run)
  const temporary = `${path}.${randomUUID()}.tmp`
  await writeFile(temporary, JSON.stringify(receipt), { mode: PRIVATE_FILE_MODE, flag: 'wx' })
  try {
    await link(temporary, path)
  } catch (error) {
    if (!hasCode(error, 'EEXIST')) throw error
  } finally {
    await rm(temporary, { force: true })
  }
}

const execFileAsync = promisify(execFile)

/** @param {number} pid */
function exists(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return !hasCode(error, 'ESRCH')
  }
}

/** @param {number} pid */
async function procStart(pid) {
  try {
    const stat = await readFile(`/proc/${pid}/stat`, 'utf8')
    const start = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[PROC_START_INDEX]
    return start ? `proc:${start}` : undefined
  } catch {
    return undefined
  }
}

/**
 * @param {number} pid
 * @returns {Promise<string | null | undefined>} the start token, `null` when no such process exists, or `undefined`
 * when this host cannot tell
 */
export async function processStart(pid) {
  if (!exists(pid)) return null
  const proc = process.platform === 'linux' ? await procStart(pid) : undefined
  if (proc) return proc
  try {
    const { stdout } = await execFileAsync('ps', ['-o', 'lstart=', '-p', String(pid)], {
      env: Object.fromEntries([
        ['LC_ALL', 'C'],
        ['PATH', process.env.PATH ?? '/usr/bin:/bin']
      ]),
      timeout: PS_TIMEOUT_MS
    })
    const start = stdout.trim()
    return start ? `ps:${start}` : null
  } catch (error) {
    return isObject(error) && error.code === 1 ? null : undefined
  }
}

/**
 * @param {string | null} recorded
 * @param {string | null | undefined} current
 */
function sameIncarnation(recorded, current) {
  if (current === null) return false
  if (recorded === null || current === undefined) return true
  const [kind] = recorded.split(':')
  return !current.startsWith(`${kind}:`) || recorded === current
}

/**
 * @param {GuardIdentity} guard
 * @returns {Promise<'alive' | 'gone'>}
 */
export async function guardStatus({ pid, start }) {
  if (!exists(pid)) return 'gone'
  return sameIncarnation(start, await processStart(pid)) ? 'alive' : 'gone'
}

/**
 * @param {GroupIdentity} group
 * @returns {Promise<'alive' | 'gone'>}
 */
export async function groupStatus({ pgid, start }) {
  if (!groupExists(pgid)) return 'gone'
  const leader = await processStart(pgid)
  // A missing leader with live members is still the original group: a group ID cannot be reused while it is populated.
  if (leader === null) return 'alive'
  return sameIncarnation(start, leader) ? 'alive' : 'gone'
}

/**
 * @param {number} pgid
 * @returns {boolean} whether the group has a member; ESRCH is the kernel's proof that none remains
 */
export function groupExists(pgid) {
  if (!Number.isInteger(pgid) || pgid < FIRST_SIGNALLABLE_GROUP) throw RangeError('Invalid process group')
  try {
    process.kill(-pgid, 0)
    return true
  } catch (error) {
    return !hasCode(error, 'ESRCH')
  }
}
