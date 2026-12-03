#!/usr/bin/env node
import { type ChildProcess, spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { killGroup } from './kill.ts'
import { shortName } from './lean/ir.ts'
import { messageOf } from './run.ts'

export const USAGE = `Usage: statechart SPEC.tla [--config FILE] [--view FILE] [--out DIR]
       statechart FILE.lean THEOREM [--view FILE] [--tactics] [--out DIR]

Checks SPEC.tla with TLC and draws its state graph as Mermaid, or elaborates FILE.lean and
compiles THEOREM's lemma dependency graph and proof tree to Mermaid flowcharts.
  --config FILE  TLC config (TLA+ only). Default: SPEC.cfg beside the spec.
  --view FILE    A module supplying plain-English labels, titles, and grouping.
                 TLA+ exports: state(vars), step(action, from, to), group(vars), colors, title.
                 state() returns a string for a flat chart, an array for parent states, or an
                 object for regions. colors gives each group blue, orange, purple, yellow,
                 teal, tan, or pink.
                 Lean exports: title, lemma(info), group(info), branch(info), caseLabel(tag, info).
  --tactics      Show raw Lean tactic lines inside proof-tree boxes (Lean only).
  --out DIR      Output folder (must be new or empty).
                 TLA+ default: SPEC-chart. Lean default: <short-theorem>-proof beside FILE.lean.
Exit code: 0 when every rule holds or the proof is clean, 1 when a rule breaks or the proof has
an audit finding (sorry, error, open goal, native computation, or non-standard axiom), 2 on
tool/check error, 130 or 143 on SIGINT or SIGTERM. Only exits 0 and 1 write output.`

const EXIT_ERROR = 2
const SIGNAL_EXIT_BASE = 128

export type Flags = {
  readonly config?: string
  readonly view?: string
  readonly out?: string
  readonly tactics?: boolean
}

export type Command =
  | { readonly mode: 'tla'; readonly flags: Flags; readonly specFile: string }
  | { readonly mode: 'lean'; readonly flags: Flags; readonly leanFile: string; readonly theorem: string }

export type Io = {
  readonly stdout: { write(chunk: string | Uint8Array): unknown }
  readonly stderr: { write(chunk: string | Uint8Array): unknown }
}

const processIo: Io = { stdout: process.stdout, stderr: process.stderr }

type Job =
  | { readonly mode: 'tla'; readonly specFile: string; readonly configFile: string }
  | { readonly mode: 'lean'; readonly leanFile: string; readonly theorem: string; readonly tactics: boolean }

type Destination = {
  readonly path: string
  readonly replaceable: Pick<fs.BigIntStats, 'dev' | 'ino'> | undefined
}

type Check = {
  readonly stage: string
  readonly done: string
  readonly dest: Destination
  readonly out: string
  readonly job: Job
  readonly view: string | undefined
}

type WorkerExit = { code: number } | { error: Error }

class UsageError extends Error {}

export const parseCommand = (argv: readonly string[]): Command => {
  try {
    const { values: flags, positionals } = parseArgs({
      args: [...argv],
      allowPositionals: true,
      options: {
        config: { type: 'string' },
        view: { type: 'string' },
        out: { type: 'string' },
        tactics: { type: 'boolean' }
      }
    })
    const [first, second, extra] = positionals
    if (first?.endsWith('.lean')) {
      if (flags.config !== undefined) throw new Error('--config applies only to TLA+ specs.')
      if (second === undefined || extra !== undefined) throw new Error('Give FILE.lean and THEOREM.')
      return { mode: 'lean', flags, leanFile: first, theorem: second }
    }
    if (flags.tactics === true) throw new Error('--tactics applies only to Lean files.')
    if (first === undefined || second !== undefined) throw new Error('Give one SPEC.tla.')
    return { mode: 'tla', flags, specFile: first }
  } catch (error) {
    throw new UsageError(messageOf(error))
  }
}

export type StopSignal = {
  readonly stopped: Promise<void>
  readonly name: () => NodeJS.Signals | undefined
  trigger: (name: NodeJS.Signals) => void
}

/** One promise the check and its caller both watch for SIGINT and SIGTERM. */
export const createStopSignal = (): StopSignal => {
  let name: NodeJS.Signals | undefined
  let release: () => void = () => undefined
  const stopped = new Promise<void>((resolve) => {
    release = resolve
  })
  return {
    stopped,
    name: () => name,
    trigger: (signal) => {
      name ??= signal
      release()
    }
  }
}

const codeOf = (error: unknown) => (error instanceof Error && 'code' in error ? error.code : undefined)

const nearestExisting = (start: string) => {
  let base = start
  while (!fs.existsSync(base)) {
    const parent = path.dirname(base)
    if (parent === base) throw new Error(`Cannot find an existing parent folder for ${start}.`)
    base = parent
  }
  return base
}

const runtimeFlags = () =>
  process.versions.deno
    ? ['run', '--quiet', '--no-prompt', '--allow-read', '--allow-write', '--allow-run', '--allow-env']
    : process.execArgv

const tempEnv = (tmp: string): NodeJS.ProcessEnv => ({
  ...process.env,
  ...Object.fromEntries([
    ['TMPDIR', tmp],
    ['TEMP', tmp],
    ['TMP', tmp]
  ])
})

const resolveDestination = (out: string): Destination => {
  let entries: string[] = []
  let dest: string
  let replaceable: Destination['replaceable']
  try {
    entries = fs.readdirSync(out)
    dest = fs.realpathSync(out)
    if (process.platform === 'win32') {
      const { dev, ino } = fs.lstatSync(dest, { bigint: true })
      replaceable = { dev, ino }
    }
  } catch (error) {
    if (codeOf(error) !== 'ENOENT')
      throw new Error(`${out} cannot be the output folder. ${messageOf(error)}. Pass --out with a new folder.`, {
        cause: error
      })
    if (fs.lstatSync(out, { throwIfNoEntry: false }))
      throw new Error(`${out} cannot be the output folder. It is a broken link. Pass --out with a new folder.`, {
        cause: error
      })
    dest = path.resolve(out)
  }
  if (entries.length)
    throw new Error(
      `${out} is not empty. It has ${entries.sort()[0]}. The command writes only to a new or empty folder. Pass --out with a new folder.`
    )
  return { path: dest, replaceable }
}

const workerArgs = (check: Check): string[] => {
  const view = check.view === undefined ? [] : [check.view]
  const { job } = check
  return job.mode === 'lean'
    ? ['lean', check.stage, job.leanFile, job.theorem, job.tactics ? '1' : '0', ...view]
    : ['tla', check.stage, job.specFile, job.configFile, ...view]
}

const workerEnv = (check: Check, tmp: string): NodeJS.ProcessEnv => ({
  ...tempEnv(tmp),
  ...(check.job.mode === 'lean' ? Object.fromEntries([['STATECHART_LEAN_OUT_DIR', check.dest.path]]) : {})
})

const spawnWorker = (check: Check, tmp: string) =>
  spawn(process.execPath, [...runtimeFlags(), path.join(import.meta.dirname, 'worker.ts'), ...workerArgs(check)], {
    detached: true,
    stdio: ['ignore', 'inherit', 'inherit'],
    env: workerEnv(check, tmp)
  })

const spawnJanitor = (check: Check, pid: number, tmp: string) =>
  spawn(
    process.execPath,
    [...runtimeFlags(), path.join(import.meta.dirname, 'janitor.ts'), String(pid), check.stage, tmp],
    { detached: true, stdio: ['pipe', 'ignore', 'ignore'] }
  )

const workerExit = (child: ChildProcess, janitor: () => ChildProcess | undefined) =>
  new Promise<WorkerExit>((resolve) => {
    child.once('error', (error) => resolve({ error }))
    child.once('exit', (code) => {
      janitor()?.stdin?.write('exited\n')
      resolve({ code: code ?? EXIT_ERROR })
    })
  })

const janitorFailure = (cleaner: ChildProcess) =>
  new Promise<Error>((resolve) => {
    cleaner.once('error', resolve)
    cleaner.once('exit', (code, signal) => resolve(new Error(`Janitor exited unexpectedly (${signal ?? code}).`)))
    cleaner.stdin?.on('error', (error) => {
      const code = codeOf(error)
      if (code !== 'EPIPE' && code !== 'ERR_STREAM_DESTROYED') resolve(error)
    })
  })

const renameOutput = ({ done, dest, out }: Check) => {
  const { path: folder, replaceable } = dest
  if (!replaceable) return fs.renameSync(done, folder)
  const current = fs.lstatSync(folder, { bigint: true, throwIfNoEntry: false })
  if (!current) return fs.renameSync(done, folder)
  if (!current.isDirectory() || current.dev !== replaceable.dev || current.ino !== replaceable.ino)
    throw new Error(`${out} changed while the check ran, so the command wrote nothing. Pass --out with a new folder.`)
  fs.rmdirSync(folder)
  try {
    fs.renameSync(done, folder)
  } catch (error) {
    try {
      fs.mkdirSync(folder)
    } catch (restoreError) {
      if (codeOf(restoreError) !== 'EEXIST')
        throw new AggregateError(
          [error, restoreError],
          `${messageOf(error)}. Could not restore the empty folder: ${messageOf(restoreError)}`
        )
    }
    throw error
  }
}

const publish = (check: Check, io: Io, verdict: number) => {
  const dest = check.dest.path
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  try {
    renameOutput(check)
  } catch (error) {
    const code = codeOf(error)
    if (code !== 'ENOTEMPTY' && code !== 'EEXIST' && code !== 'EPERM') throw error
    let entries: string[]
    try {
      entries = fs.readdirSync(dest).sort()
    } catch (inspectionError) {
      if (code === 'EPERM') throw error
      throw inspectionError
    }
    if (code === 'EPERM' && !entries.length) throw error
    throw new Error(
      `${path.join(check.out, entries[0] ?? '')} appeared while the check ran, so the command wrote nothing. Pass --out with a new folder.`,
      { cause: error }
    )
  }
  io.stdout.write(fs.readFileSync(path.join(dest, 'report.md')))
  io.stdout.write(`\nWrote ${check.out}\n`)
  return verdict
}

const conclude = async (check: Check, io: Io, stop: StopSignal, worker: ChildProcess, exited: Promise<WorkerExit>) => {
  const running = worker.exitCode === null && worker.signalCode === null
  const groupOutlivesWorker = process.platform !== 'win32'
  if (worker.pid !== undefined && (running || groupOutlivesWorker)) await killGroup(worker.pid)
  const result = await exited
  if ('error' in result) throw result.error
  const stopped = stop.name()
  if (stopped) {
    io.stderr.write(`${stopped} stopped the check, so the command wrote nothing.\n`)
    return SIGNAL_EXIT_BASE + os.constants.signals[stopped]
  }
  if (worker.signalCode) {
    io.stderr.write(`${worker.signalCode} killed the check, so the command wrote nothing.\n`)
    return EXIT_ERROR
  }
  if ((result.code === 0 || result.code === 1) && fs.existsSync(check.done)) return publish(check, io, result.code)
  return EXIT_ERROR
}

async function cleanUpRun(
  stage: string,
  tmp: string | undefined,
  worker: ChildProcess | undefined,
  janitor: ChildProcess | undefined
) {
  const errors: unknown[] = []
  const running = worker !== undefined && worker.exitCode === null && worker.signalCode === null
  if (worker?.pid !== undefined && (running || process.platform !== 'win32')) {
    try {
      await killGroup(worker.pid)
    } catch (error) {
      errors.push(error)
    }
  }
  for (const folder of [stage, tmp]) {
    if (folder === undefined) continue
    try {
      fs.rmSync(folder, { recursive: true, force: true })
    } catch (error) {
      errors.push(error)
    }
  }
  try {
    janitor?.kill('SIGKILL')
  } catch (error) {
    errors.push(error)
  }
  return errors
}

const run = async (check: Check, io: Io, stop: StopSignal): Promise<number> => {
  let tmp: string | undefined
  let janitor: ChildProcess | undefined
  let worker: ChildProcess | undefined
  let result: { ok: true; code: number } | { ok: false; error: unknown }
  try {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'statechart-'))
    worker = spawnWorker(check, tmp)
    const exited = workerExit(worker, () => janitor)
    let janitorEnded: Promise<Error> | undefined
    if (worker.pid !== undefined) {
      janitor = spawnJanitor(check, worker.pid, tmp)
      janitorEnded = janitorFailure(janitor)
    }
    const first = await Promise.race(
      janitorEnded === undefined ? [stop.stopped, exited] : [stop.stopped, exited, janitorEnded]
    )
    if (first instanceof Error) throw first
    if (first && 'error' in first) throw first.error
    result = { ok: true, code: await conclude(check, io, stop, worker, exited) }
  } catch (error) {
    result = { ok: false, error }
  }
  const cleanupErrors = await cleanUpRun(check.stage, tmp, worker, janitor)
  if (cleanupErrors.length) {
    const errors = result.ok ? cleanupErrors : [result.error, ...cleanupErrors]
    throw new AggregateError(errors, errors.map(messageOf).join('; '), { cause: errors[0] })
  }
  if (!result.ok) throw result.error
  return result.code
}

const sanitizeDirName = (name: string) => name.replace(/[^A-Za-z0-9._-]+/g, '_')

/** The worker job and default output folder for a command. Missing inputs fail before anything is staged. */
const planJob = (command: Command): { job: Job; defaultOut: string } => {
  if (command.mode === 'tla') {
    const { specFile } = command
    const configFile = command.flags.config ?? specFile.replace(/\.tla$/, '.cfg')
    if (!fs.existsSync(configFile)) throw new Error(`Cannot find the TLC config ${configFile}. Pass --config FILE.`)
    return { job: { mode: 'tla', specFile, configFile }, defaultOut: specFile.replace(/\.tla$/, '-chart') }
  }
  const { leanFile, theorem, flags } = command
  // The replay seam reads recorded facts, so the Lean file itself need not exist then.
  if (!process.env.STATECHART_LEAN_REPLAY && !fs.existsSync(leanFile))
    throw new Error(`Cannot find Lean file ${leanFile}.`)
  if (flags.view !== undefined && !fs.existsSync(flags.view))
    throw new Error(`Cannot find the view file ${flags.view}.`)
  return {
    job: { mode: 'lean', leanFile, theorem, tactics: flags.tactics === true },
    defaultOut: path.join(path.dirname(leanFile), `${sanitizeDirName(shortName(theorem))}-proof`)
  }
}

const checkCommand = async (command: Command, io: Io, stop: StopSignal): Promise<number> => {
  const { job, defaultOut } = planJob(command)
  const out = command.flags.out ?? defaultOut
  const dest = resolveDestination(out)
  const { path: folder } = dest
  const stage = fs.mkdtempSync(
    path.join(nearestExisting(path.dirname(folder)), `.${path.basename(folder)}.statechart-`)
  )
  return run({ stage, done: path.join(stage, 'done'), dest, out, job, view: command.flags.view }, io, stop)
}

/**
 * Run the command and return its exit code. The entry point below turns that
 * into `process.exit`, which keeps the whole flow testable in process.
 */
export const statechartMain = async (
  argv: readonly string[],
  io: Io = processIo,
  stop: StopSignal = createStopSignal()
): Promise<number> => {
  try {
    return await checkCommand(parseCommand(argv), io, stop)
  } catch (error) {
    io.stderr.write(error instanceof UsageError ? `${error.message}\n\n${USAGE}\n` : `${messageOf(error)}\n`)
    return EXIT_ERROR
  }
}

if (import.meta.main) {
  const stop = createStopSignal()
  for (const name of ['SIGINT', 'SIGTERM'] as const) process.on(name, () => stop.trigger(name))
  process.exit(await statechartMain(process.argv.slice(2), processIo, stop))
}
