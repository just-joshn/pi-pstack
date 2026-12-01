/// <reference types="node" />
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { groupExists, isToken, processStart, publishReceipt, writeLeaseSync } from './worker-lease.mjs'

/**
 * A per-worker guard that owns one Pi process group. The supervising Pi process holds an IPC channel to it; when that
 * channel closes, however the supervisor died, the guard cancels precisely the group it spawned, waits for the kernel
 * to report the group empty, and only then publishes a terminal receipt. It exits with the worker and runs no longer.
 *
 * Usage: node worker-guard.mjs --dir <batch dir> --id <worker id> --run <run id> -- <pi file> [pi args...]
 *
 * @typedef {import('./worker-lease.mjs').Outcome} Outcome
 * @typedef {import('./worker-lease.mjs').GuardIdentity} GuardIdentity
 * @typedef {{ code: number | null, signal: string | null }} Exit
 * @typedef {{
 *   connected: () => boolean,
 *   send: (message: object) => Promise<void>,
 *   onMessage: (listener: (message: unknown) => void) => void,
 *   onLost: (listener: () => void) => void,
 *   close: () => void
 * }} Channel
 * @typedef {{
 *   dir: string,
 *   id: string,
 *   run: string,
 *   file: string,
 *   args: string[],
 *   channel: Channel,
 *   stdio?: import('node:child_process').StdioOptions,
 *   graceMs?: number,
 *   killWaitMs?: number
 * }} GuardOptions
 */

const TERM_GRACE_MS = 2000
const KILL_WAIT_MS = 10_000
const POLL_MS = 50
const FAILURE_EXIT = 70
const CLAIM_MODE = 0o600
const usage = 'Usage: node worker-guard.mjs --dir <dir> --id <id> --run <run> -- <file> [args...]'
const stopSignals = /** @type {const} */ (['SIGTERM', 'SIGINT', 'SIGHUP'])

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)

/** The supervisor's end of the lifetime pipe is the Node IPC channel this process was started with. */
export function processChannel() {
  /** @type {Channel} */
  const channel = {
    connected: () => process.connected,
    send: (message) =>
      new Promise((done) => {
        if (process.connected && process.send) process.send(message, () => done())
        else done()
      }),
    onMessage: (listener) => void process.on('message', listener),
    onLost: (listener) => void process.once('disconnect', listener),
    close: () => {
      if (process.connected && process.disconnect) process.disconnect()
    }
  }
  return channel
}

class Guard {
  /** Aborted with the reason the worker is being stopped; the guard itself never aborts it. */
  stopped = new AbortController()
  /** @type {number | undefined} */
  pgid = undefined
  /** @type {number | undefined} */
  killedAt = undefined
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  escalation = undefined
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  deadline = undefined
  /** Aborted when SIGKILL was sent and the worker had still not gone after the wait this guard allows. */
  unkillable = new AbortController()
  terminated = false
  /** Aborted once the worker is settled, so closing the channel ourselves cannot start another cancellation. */
  settled = new AbortController()

  /** @param {GuardOptions} options */
  constructor(options) {
    this.options = options
  }

  /** @returns {'cancelled' | 'supervisor-lost' | undefined} */
  get reason() {
    if (!this.stopped.signal.aborted) return undefined
    return this.stopped.signal.reason === 'supervisor-lost' ? 'supervisor-lost' : 'cancelled'
  }

  /** Asks the group to stop with SIGTERM and escalates to SIGKILL after the grace period. */
  stop(/** @type {'cancelled' | 'supervisor-lost'} */ reason) {
    if (this.settled.signal.aborted) return
    if (!this.stopped.signal.aborted) this.stopped.abort(reason)
    if (this.pgid === undefined || this.terminated) return
    this.terminated = true
    this.signal('SIGTERM')
    this.escalation = setTimeout(() => this.kill(), this.options.graceMs ?? TERM_GRACE_MS)
  }

  kill() {
    if (this.settled.signal.aborted) return
    if (!this.stopped.signal.aborted) this.stopped.abort('cancelled')
    this.terminated = true
    clearTimeout(this.escalation)
    if (this.pgid === undefined || this.killedAt !== undefined) return
    this.killedAt = Date.now()
    this.signal('SIGKILL')
    this.deadline = setTimeout(() => this.unkillable.abort(), this.options.killWaitMs ?? KILL_WAIT_MS)
  }

  /** @param {NodeJS.Signals} name Sent only to the group this guard spawned. */
  signal(name) {
    if (this.pgid === undefined) return
    try {
      process.kill(-this.pgid, name)
    } catch (error) {
      // macOS answers EPERM, not ESRCH, for a group whose only members are zombies waiting to be reaped.
      if (isObject(error) && (error.code === 'ESRCH' || error.code === 'EPERM')) return
      // Any other failure leaves the group populated, which the wait for emptiness then reports as stuck.
      process.stderr.write(`worker guard could not signal its group: ${String(error)}\n`)
    }
  }

  /** @param {unknown} message */
  command(message) {
    if (!isObject(message)) return
    if (message.type === 'term') this.stop('cancelled')
    if (message.type === 'kill') this.kill()
  }

  /**
   * Polls only once the leader has exited, to find stragglers; while the leader runs, nothing is polled.
   *
   * @param {number} pgid
   * @returns {Promise<boolean>} whether the group is empty; false only when SIGKILL did not clear it in time
   */
  async waitEmpty(pgid) {
    while (groupExists(pgid) && !this.unkillable.signal.aborted) await delay(POLL_MS)
    return !groupExists(pgid)
  }

  /**
   * @param {Outcome} outcome
   * @param {Exit | null} exit
   */
  async finish(outcome, exit) {
    this.settled.abort()
    clearTimeout(this.escalation)
    clearTimeout(this.deadline)
    const { dir, id, run, channel } = this.options
    const at = new Date().toISOString()
    await publishReceipt(dir, { v: 1, id, run, outcome, exit, by: 'guard', at }).catch(
      (/** @type {unknown} */ error) => {
        process.stderr.write(`worker guard could not publish its receipt: ${String(error)}\n`)
      }
    )
    await channel.send({ type: 'settled', outcome, code: exit?.code ?? null, signal: exit?.signal ?? null })
    channel.close()
    return 0
  }

  /** @param {import('node:child_process').ChildProcess} child */
  async launchFailed(child) {
    const [error] = await once(child, 'error')
    const message = error instanceof Error ? error.message : 'spawn failed'
    await this.options.channel.send({ type: 'launch-failed', message })
    return this.finish('launch-failed', null)
  }

  /**
   * @param {import('node:child_process').ChildProcess} child
   * @param {GuardIdentity} guard
   * @param {number} pgid
   */
  async watch(child, guard, pgid) {
    const { dir, id, run, channel } = this.options
    /** @type {Promise<Exit>} */
    const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })))
    const gaveUp = once(this.unkillable.signal, 'abort').then(() => undefined)
    const announced = exited.then(() => channel.send({ type: 'leader-exit' }))
    await channel.send({ type: 'launched', pgid })
    const start = await processStart(pgid)
    if (typeof start === 'string') {
      const lease = { v: /** @type {const} */ (1), id, run, state: /** @type {const} */ ('running'), guard }
      writeLeaseSync(dir, { ...lease, group: { pgid, start }, at: new Date().toISOString() })
    }
    const exit = await Promise.race([exited, gaveUp])
    if (exit && (await this.waitEmpty(pgid))) {
      await announced
      return this.finish(this.reason ?? 'exited', exit)
    }
    this.settled.abort()
    clearTimeout(this.escalation)
    clearTimeout(this.deadline)
    await channel.send({ type: 'stuck', pgid })
    channel.close()
    return FAILURE_EXIT
  }

  /** @returns {Promise<number>} the exit code of this guard */
  async supervise() {
    const { dir, id, run, channel } = this.options
    channel.onMessage((message) => this.command(message))
    channel.onLost(() => this.stop('supervisor-lost'))
    if (!channel.connected()) this.stop('supervisor-lost')
    const guard = { pid: process.pid, start: (await processStart(process.pid)) ?? null }
    const lease = { v: /** @type {const} */ (1), id, run, guard }
    writeLeaseSync(dir, { ...lease, state: 'launching', group: null, at: new Date().toISOString() })
    if (this.reason) return this.finish(this.reason, null)
    const child = spawn(this.options.file, this.options.args, {
      stdio: this.options.stdio ?? ['ignore', 'inherit', 'inherit'],
      detached: true
    })
    child.on('error', () => undefined)
    if (child.pid === undefined) return this.launchFailed(child)
    this.pgid = child.pid
    const group = { pgid: child.pid, start: null }
    writeLeaseSync(dir, { ...lease, state: 'running', group, at: new Date().toISOString() })
    return this.watch(child, guard, child.pid)
  }

  /** @returns {Promise<number>} the exit code of this guard; the group never outlives an internal failure */
  async run() {
    try {
      return await this.supervise()
    } catch (error) {
      this.kill()
      throw error
    }
  }
}

/** @param {GuardOptions} options */
export const runGuard = (options) => new Guard(options).run()

/**
 * @param {string[]} argv arguments after the script path
 * @returns {Omit<GuardOptions, 'channel'>}
 */
export function parseArgs(argv) {
  const split = argv.indexOf('--')
  const [file, ...args] = split < 0 ? [] : argv.slice(split + 1)
  const given = split < 0 ? [] : argv.slice(0, split)
  /** @type {Map<string, string>} */
  const flags = new Map()
  for (let i = 0; i + 1 < given.length; i += 2) flags.set(String(given[i]), String(given[i + 1]))
  const dir = flags.get('--dir')
  const id = flags.get('--id')
  const run = flags.get('--run')
  if (!file || !dir || !isToken(id) || !isToken(run)) throw Error(usage)
  return { dir, id, run, file, args }
}

/**
 * @param {string[]} argv
 * @param {Channel} channel
 */
export async function main(argv, channel = processChannel()) {
  const options = parseArgs(argv)
  const claim = join(options.dir, `${options.id}.guard.lock`)
  await writeFile(claim, options.run, { flag: 'wx', mode: CLAIM_MODE })
  const guard = new Guard({ ...options, channel })
  const cancel = () => guard.stop('cancelled')
  for (const name of stopSignals) process.on(name, cancel)
  try {
    return await guard.run()
  } finally {
    for (const name of stopSignals) process.off(name, cancel)
    if (guard.pgid === undefined || !groupExists(guard.pgid)) await rm(claim, { force: true })
  }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2))
