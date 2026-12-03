/// <reference types="node" />
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { renameSync, rmSync, writeFileSync } from 'node:fs'
import { link, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'

/**
 * @typedef {{ pid: number, start: string | null }} GuardIdentity
 * @typedef {{ pgid: number, start: string | null }} GroupIdentity
 * @typedef {{ status: 'found', token: string } | { status: 'gone' } | { status: 'unknown' }} ProcessStart
 * @typedef {{
 *   v: 1,
 *   id: string,
 *   run: string,
 *   state: 'launching' | 'running',
 *   guard: GuardIdentity,
 *   group: GroupIdentity | null,
 *   at: string
 * }} Lease
 * @typedef {{
 *   v: 1,
 *   id: string,
 *   run: string,
 *   gen: number,
 *   kind: 'guard' | 'sdk',
 *   owner: GuardIdentity | null
 * }} Claim
 * @typedef {'exited' | 'cancelled' | 'supervisor-lost' | 'launch-failed' | 'recovered'} Outcome
 * @typedef {{
 *   v: 1,
 *   id: string,
 *   run: string,
 *   outcome: Outcome,
 *   exit: { code: number | null, signal: string | null } | null,
 *   by: 'guard' | 'recovery' | 'sdk',
 *   at: string
 * }} Receipt
 * @typedef {{ v: 1, id: string, run: string, error: string, at: string }} Fault
 */

const claimOutcomes = /** @type {const} */ (['exited', 'cancelled', 'supervisor-lost', 'launch-failed', 'recovered'])
const MAX_GENERATION = 999_999_999
const PRIVATE_FILE_MODE = 0o600
const PS_TIMEOUT_MS = 2000
const FAULT_TEXT_LIMIT = 4000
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
 * @param {number} pgid
 * @param {NodeJS.Signals} signal
 * @returns {unknown}
 */
export function signalGroup(pgid, signal) {
  if (!Number.isInteger(pgid) || pgid < FIRST_SIGNALLABLE_GROUP) throw RangeError('Invalid process group')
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
 * @param {string} [run]
 */
export const leasePath = (dir, id, run) =>
  join(dir, `${token(id)}${run === undefined ? '' : `.${token(run)}`}.guard.json`)
/**
 * @param {string} dir
 * @param {string} id
 * @param {number} gen
 */
export const claimPath = (dir, id, gen) => join(dir, `${token(id)}.claim.${gen}.json`)
/**
 * Claims written before generations existed: one mutable file holding the run ID, read as generation 0.
 * @param {string} dir
 * @param {string} id
 */
const legacyClaimPath = (dir, id) => join(dir, `${token(id)}.guard.lock`)
/**
 * @param {string} dir
 * @param {string} id
 * @param {string} run
 */
export const receiptPath = (dir, id, run) => join(dir, `${token(id)}.${token(run)}.receipt.json`)

/**
 * @param {string} dir
 * @param {Lease} lease
 * @param {boolean} [legacy]
 */
export function writeLeaseSync(dir, lease, legacy = false) {
  const path = leasePath(dir, lease.id, legacy ? undefined : lease.run)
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
 * @param {string} path
 * @param {string} content
 * @returns {Promise<boolean>} false when the file already exists
 */
async function publishFileOnce(path, content) {
  const temporary = `${path}.${randomUUID()}.tmp`
  await writeFile(temporary, content, { mode: PRIVATE_FILE_MODE, flag: 'wx' })
  try {
    await link(temporary, path)
    return true
  } catch (error) {
    if (!hasCode(error, 'EEXIST')) throw error
    return false
  } finally {
    await rm(temporary, { force: true })
  }
}

/**
 * @param {string} dir
 * @param {Receipt} receipt
 */
export async function publishReceipt(dir, receipt) {
  await publishFileOnce(receiptPath(dir, receipt.id, receipt.run), JSON.stringify(receipt))
}

/**
 * @param {string} dir
 * @param {string} id
 * @param {string} run
 * @returns {Promise<Receipt | 'invalid' | undefined>}
 */
export async function readReceipt(dir, id, run) {
  try {
    const value = JSON.parse(await readFile(receiptPath(dir, id, run), 'utf8'))
    if (!isObject(value) || value.v !== 1 || value.id !== id || value.run !== run) return 'invalid'
    const outcome = claimOutcomes.find((known) => known === value.outcome)
    const { by, at, exit } = value
    if (!outcome || (by !== 'guard' && by !== 'sdk' && by !== 'recovery') || typeof at !== 'string') return 'invalid'
    const parsedExit = isObject(exit)
      ? {
          code: typeof exit.code === 'number' ? exit.code : null,
          signal: typeof exit.signal === 'string' ? exit.signal : null
        }
      : null
    return { v: /** @type {const} */ (1), id, run, outcome, by, at, exit: parsedExit }
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return undefined
    if (error instanceof SyntaxError) return 'invalid'
    throw error
  }
}

/**
 * Why a run could not release its claim. It never releases the claim: it explains to inspection why a live owner
 * will not settle on its own.
 * @param {string} dir
 * @param {string} id
 * @param {string} run
 */
export const faultPath = (dir, id, run) => join(dir, `${token(id)}.${token(run)}.fault.json`)

/**
 * @param {string} dir
 * @param {Fault} fault
 */
export async function publishFault(dir, fault) {
  const error = fault.error.slice(0, FAULT_TEXT_LIMIT)
  await publishFileOnce(faultPath(dir, fault.id, fault.run), JSON.stringify({ ...fault, error }))
}

/**
 * @param {string} dir
 * @param {string} id
 * @param {string} run
 * @returns {Promise<Fault | undefined>}
 */
export async function readFault(dir, id, run) {
  const file = faultPath(dir, id, run)
  let text
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return undefined
    throw error
  }
  const value = JSON.parse(text)
  if (
    !isObject(value) ||
    value.v !== 1 ||
    value.id !== id ||
    value.run !== run ||
    typeof value.error !== 'string' ||
    typeof value.at !== 'string'
  )
    throw new Error(`Invalid SDK writer fault record: ${file}`)
  return { v: 1, id, run, error: value.error.slice(0, FAULT_TEXT_LIMIT), at: value.at }
}

/**
 * @param {unknown} value
 * @param {string} id
 * @returns {Claim | undefined}
 */
function parseClaim(value, id) {
  if (!isObject(value) || value.v !== 1 || value.id !== id || !isToken(value.run)) return undefined
  const { gen, kind, owner } = value
  if (!Number.isSafeInteger(gen) || Number(gen) < 1 || (kind !== 'guard' && kind !== 'sdk')) return undefined
  if (owner === null) return { v: 1, id, run: value.run, gen: Number(gen), kind, owner: null }
  if (!isObject(owner) || !Number.isInteger(owner.pid) || Number(owner.pid) < 1) return undefined
  const start = typeof owner.start === 'string' ? owner.start : null
  return { v: 1, id, run: value.run, gen: Number(gen), kind, owner: { pid: Number(owner.pid), start } }
}

/**
 * @param {string} dir
 * @param {string} id
 * @returns {Promise<Claim | 'invalid' | undefined>} the highest-generation claim; `invalid` when it cannot be read
 */
export async function latestClaim(dir, id) {
  const pattern = new RegExp(`^${token(id)}\\.claim\\.([1-9][0-9]{0,8})\\.json$`)
  /** @type {string[]} */
  let names = []
  try {
    names = await readdir(dir)
  } catch (error) {
    if (!hasCode(error, 'ENOENT')) throw error
  }
  let gen = 0
  for (const name of names) {
    const match = pattern.exec(name)
    if (match) gen = Math.max(gen, Number(match[1]))
  }
  try {
    if (gen > 0) {
      const claim = parseClaim(JSON.parse(await readFile(claimPath(dir, id, gen), 'utf8')), id)
      return claim?.gen === gen ? claim : 'invalid'
    }
    const run = (await readFile(legacyClaimPath(dir, id), 'utf8')).trim()
    return isToken(run) ? { v: 1, id, run, gen: 0, kind: 'guard', owner: null } : 'invalid'
  } catch (error) {
    if (error instanceof SyntaxError) return 'invalid'
    if (hasCode(error, 'ENOENT') && gen === 0) return undefined
    throw error
  }
}

/** @param {string} message */
const held = (message) => Object.assign(new Error(message), { code: 'EEXIST' })

/**
 * Become the writer of a worker by atomically creating the next claim generation. Fails closed while the highest
 * generation has no receipt, so two owners racing for one worker cannot both win.
 * @param {string} dir
 * @param {{ id: string, run: string, kind: Claim['kind'], owner: GuardIdentity | null }} owner
 * @returns {Promise<Claim>}
 */
export async function acquireClaim(dir, { id, run, kind, owner }) {
  const latest = await latestClaim(dir, id)
  if (latest === 'invalid') throw held(`The writer claim of worker ${id} is unreadable`)
  const currentReceipt = await readReceipt(dir, id, run)
  if (currentReceipt === 'invalid')
    throw held(`The release receipt for run ${token(run)} of worker ${id} is unreadable`)
  if (latest?.run === run || currentReceipt) throw held(`Run ${token(run)} of worker ${id} already had a writer`)
  if (latest) {
    const priorReceipt = await readReceipt(dir, id, latest.run)
    if (priorReceipt === 'invalid')
      throw held(`The release receipt for run ${latest.run} of worker ${id} is unreadable`)
    if (!priorReceipt) throw held(`Worker ${id} is claimed by run ${latest.run}`)
  }
  /** @type {Claim} */
  const claim = { v: 1, id, run, gen: (latest?.gen ?? 0) + 1, kind, owner }
  if (claim.gen > MAX_GENERATION) throw held(`Worker ${id} has no remaining claim generations`)
  if (!(await publishFileOnce(claimPath(dir, id, claim.gen), JSON.stringify(claim))))
    throw held(`Worker ${id} was claimed by another run`)
  return claim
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
 * @returns {Promise<ProcessStart>}
 */
export async function processStart(pid) {
  if (!exists(pid)) return { status: 'gone' }
  if (process.platform === 'win32') return { status: 'unknown' }
  const proc = process.platform === 'linux' ? await procStart(pid) : undefined
  if (proc) return { status: 'found', token: proc }
  try {
    const { stdout } = await execFileAsync('ps', ['-o', 'lstart=', '-p', String(pid)], {
      env: Object.fromEntries([
        ['LC_ALL', 'C'],
        ['PATH', process.env.PATH ?? '/usr/bin:/bin']
      ]),
      timeout: PS_TIMEOUT_MS
    })
    const start = stdout.trim()
    return start ? { status: 'found', token: `ps:${start}` } : { status: 'gone' }
  } catch (error) {
    return isObject(error) && error.code === 1 ? { status: 'gone' } : { status: 'unknown' }
  }
}

/** @returns {Promise<GuardIdentity>} */
export async function selfIdentity() {
  const start = await processStart(process.pid)
  return { pid: process.pid, start: start.status === 'found' ? start.token : null }
}

/**
 * @param {string | null} recorded
 * @param {ProcessStart} current
 */
function sameIncarnation(recorded, current) {
  if (current.status === 'gone') return false
  if (recorded === null || current.status === 'unknown') return true
  const [kind] = recorded.split(':')
  return !current.token.startsWith(`${kind}:`) || recorded === current.token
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
  if (leader.status === 'gone') return 'alive'
  return sameIncarnation(start, leader) ? 'alive' : 'gone'
}

/**
 * @param {number} pgid
 * @returns {boolean}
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
