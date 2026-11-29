#!/usr/bin/env node
import { type ChildProcess, spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { killGroup } from './kill.ts'
import { messageOf } from './run.ts'

export const USAGE = `Usage: statechart SPEC.tla [--config FILE] [--view FILE] [--out DIR]

Checks SPEC.tla with TLC and draws its state graph as Mermaid. Above 500 states, the chart
draws only the paths to the rules that break, and with no rule broken there is no chart.mmd.
  --config FILE  TLC config. Default: SPEC.cfg beside the spec.
  --view FILE    A module that exports state(vars) and, if you want, step(action, from, to),
                 group(vars), colors, and title. state() returns a string for a flat chart, an
                 array for parent states, or an object for regions. Default: each state's values.
                 colors gives each group blue, orange, purple, yellow, teal, tan, or pink.
  --out DIR      Where to write report.md, chart.mmd, tlc.out, and tlc-RULE.out for each
                 property that breaks and each rule that breaks off the chart. The folder must
                 be new or empty. Default: SPEC-chart.
Exit code: TLC's own on the config as written: 0 when every rule holds, 1 when a rule breaks,
and 2 when TLC stops with an error, a signal kills the check, or the command cannot run. 130 or
143 when SIGINT or SIGTERM stops the check. Only exits 0 and 1 write output.`

const EXIT_ERROR = 2
const SIGNAL_EXIT_BASE = 128

export type Flags = {
  readonly config?: string
  readonly view?: string
  readonly out?: string
}

export type Command = {
  readonly flags: Flags
  readonly specFile: string
}

export type Io = {
  readonly stdout: { write(chunk: string | Uint8Array): unknown }
  readonly stderr: { write(chunk: string | Uint8Array): unknown }
}

const processIo: Io = { stdout: process.stdout, stderr: process.stderr }

type Check = {
  readonly stage: string
  readonly done: string
  readonly dest: string
  readonly out: string
  readonly specFile: string
  readonly configFile: string
  readonly view: string | undefined
}

type WorkerExit = { code: number } | { error: Error }

class UsageError extends Error {}

export const parseCommand = (argv: readonly string[]): Command => {
  try {
    const { values: flags, positionals } = parseArgs({
      args: [...argv],
      allowPositionals: true,
      options: { config: { type: 'string' }, view: { type: 'string' }, out: { type: 'string' } }
    })
    const [specFile, extra] = positionals
    if (specFile === undefined || extra !== undefined) throw new Error('Give one SPEC.tla.')
    return { flags, specFile }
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
  while (!fs.existsSync(base)) base = path.dirname(base)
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

const resolveDestination = (out: string) => {
  let entries: string[] = []
  let dest: string
  try {
    entries = fs.readdirSync(out)
    dest = fs.realpathSync(out)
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
  return dest
}

const spawnWorker = (check: Check, tmp: string) =>
  spawn(
    process.execPath,
    [
      ...runtimeFlags(),
      path.join(import.meta.dirname, 'worker.ts'),
      check.stage,
      check.specFile,
      check.configFile,
      ...(check.view === undefined ? [] : [check.view])
    ],
    {
      detached: true,
      stdio: ['ignore', 'inherit', 'inherit'],
      env: tempEnv(tmp)
    }
  )

const spawnJanitor = (check: Check, pid: number | undefined, tmp: string) =>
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
  })

const publish = (check: Check, io: Io, verdict: number) => {
  fs.mkdirSync(path.dirname(check.dest), { recursive: true })
  try {
    fs.renameSync(check.done, check.dest)
  } catch (error) {
    const code = codeOf(error)
    if (code !== 'ENOTEMPTY' && code !== 'EEXIST' && code !== 'EPERM') throw error
    let entries: string[]
    try {
      entries = fs.readdirSync(check.dest).sort()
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
  io.stdout.write(fs.readFileSync(path.join(check.dest, 'report.md')))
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

const run = async (check: Check, io: Io, stop: StopSignal): Promise<number> => {
  let tmp: string | undefined
  let janitor: ChildProcess | undefined
  let worker: ChildProcess | undefined
  try {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'statechart-'))
    worker = spawnWorker(check, tmp)
    const exited = workerExit(worker, () => janitor)
    janitor = spawnJanitor(check, worker.pid, tmp)
    const janitorEnded = janitorFailure(janitor)
    janitor.stdin?.on('error', () => undefined)
    const first = await Promise.race([stop.stopped, exited, janitorEnded])
    if (first instanceof Error) throw first
    if (first && 'error' in first) throw first.error
    return await conclude(check, io, stop, worker, exited)
  } finally {
    if (worker?.pid !== undefined && worker.exitCode === null && worker.signalCode === null) await killGroup(worker.pid)
    fs.rmSync(check.stage, { recursive: true, force: true })
    if (tmp !== undefined) fs.rmSync(tmp, { recursive: true, force: true })
    janitor?.kill('SIGKILL')
  }
}

const checkCommand = async (command: Command, io: Io, stop: StopSignal): Promise<number> => {
  const { flags, specFile } = command
  const configFile = flags.config ?? specFile.replace(/\.tla$/, '.cfg')
  if (!fs.existsSync(configFile)) throw new Error(`Cannot find the TLC config ${configFile}. Pass --config FILE.`)
  const out = flags.out ?? specFile.replace(/\.tla$/, '-chart')
  const dest = resolveDestination(out)
  const stage = fs.mkdtempSync(path.join(nearestExisting(path.dirname(dest)), `.${path.basename(dest)}.statechart-`))
  const done = path.join(stage, 'done')
  return run({ stage, done, dest, out, specFile, configFile, view: flags.view }, io, stop)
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
