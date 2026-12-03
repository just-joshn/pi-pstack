import type * as childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest'

import { createStopSignal, statechartMain, USAGE } from '../../../skills/statechart/scripts/statechart.ts'

const fake = vi.hoisted(() => ({ spawn: vi.fn(), killGroup: vi.fn() }))

vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof childProcess>()),
  spawn: fake.spawn
}))

vi.mock('../../../skills/statechart/scripts/kill.ts', () => ({ killGroup: fake.killGroup }))

class FakeChild extends EventEmitter {
  readonly pid: number | undefined
  exitCode: number | null = null
  signalCode: NodeJS.Signals | null = null
  readonly stdin = { write: vi.fn(), on: vi.fn() }

  constructor(pid?: number) {
    super()
    this.pid = pid
  }

  exit(code: number | null, signal: NodeJS.Signals | null) {
    this.exitCode = code
    this.signalCode = signal
    this.emit('exit', code, signal)
  }

  kill(signal: NodeJS.Signals) {
    this.exit(null, signal)
  }
}

const capture = () => {
  let text = ''
  return {
    write: (chunk: string | Uint8Array) => {
      text += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
      return true
    },
    text: () => text
  }
}

const SIGINT_EXIT = 130
const WORKER_PID = 6_000
const JANITOR_PID = 7_000

const dirs: string[] = []
let dir: string
let spec: string
let config: string
let workers: FakeChild[]
let janitors: FakeChild[]
let janitorArgs: string[]

const tempDir = () => {
  const made = fs.mkdtempSync(path.join(os.tmpdir(), 'statechart-cli-main-'))
  dirs.push(made)
  return made
}

const scriptWorker = (behaviour: (worker: FakeChild, stage: string) => void) => {
  fake.spawn.mockImplementation((_file: string, args: string[]) => {
    const at = args.findIndex((arg) => arg.endsWith('worker.ts'))
    if (at === -1) {
      const janitor = new FakeChild(JANITOR_PID)
      janitors.push(janitor)
      janitorArgs = args
      return janitor
    }
    const worker = new FakeChild(WORKER_PID)
    workers.push(worker)
    setTimeout(() => behaviour(worker, args[at + 2] ?? ''), 0)
    return worker
  })
}

const run = (args: string[], io = { stdout: capture(), stderr: capture() }, stop = createStopSignal()) =>
  statechartMain(args, io, stop).then((code) => ({ code, io }))

beforeEach(() => {
  dir = tempDir()
  spec = path.join(dir, 'M.tla')
  config = path.join(dir, 'M.cfg')
  fs.writeFileSync(spec, '---- MODULE M ----\n====\n')
  fs.writeFileSync(config, 'INIT Init\nNEXT Next\n')
  workers = []
  janitors = []
  janitorArgs = []
  fake.spawn.mockReset()
  fake.killGroup.mockReset()
  fake.killGroup.mockImplementation(async (pid: number) => {
    for (const worker of workers)
      if (worker.pid === pid && worker.exitCode === null && worker.signalCode === null) worker.exit(null, 'SIGKILL')
  })
})

afterEach(() => {
  vi.restoreAllMocks()
  for (const made of dirs.splice(0)) fs.rmSync(made, { recursive: true, force: true })
})

describe('statechartMain usage', () => {
  test('names the spec it needs and prints the usage', async () => {
    const { code, io } = await run([])
    expect(code).toBe(2)
    expect(io.stderr.text()).toBe(`Give one SPEC.tla.\n\n${USAGE}\n`)
    expect(io.stdout.text()).toBe('')
  })

  test('refuses a second positional argument', async () => {
    const { code, io } = await run([spec, 'extra'])
    expect(code).toBe(2)
    expect(io.stderr.text()).toContain('Give one SPEC.tla.')
  })

  test('prints the usage after an unknown flag', async () => {
    const { code, io } = await run([spec, '--bogus'])
    expect(code).toBe(2)
    expect(io.stderr.text()).toMatch(/--bogus[\s\S]*Usage: statechart SPEC\.tla/)
  })
})

describe('statechartMain input and output folders', () => {
  test('names the config it cannot find', async () => {
    fs.rmSync(config)
    const { code, io } = await run([spec])
    expect(code).toBe(2)
    expect(io.stderr.text()).toBe(`Cannot find the TLC config ${config}. Pass --config FILE.\n`)
  })

  test('refuses an output folder that already holds files', async () => {
    const out = path.join(dir, 'out')
    fs.mkdirSync(out)
    fs.writeFileSync(path.join(out, 'keep.txt'), 'mine')
    const { code, io } = await run([spec, '--out', out])
    expect(code).toBe(2)
    expect(io.stderr.text()).toMatch(/out is not empty\. It has keep\.txt\./)
    expect(fs.readdirSync(out)).toStrictEqual(['keep.txt'])
  })

  test('refuses a broken link as the output folder', async () => {
    const out = path.join(dir, 'linked')
    fs.symlinkSync(path.join(dir, 'missing'), out, process.platform === 'win32' ? 'junction' : 'dir')
    const { code, io } = await run([spec, '--out', out])
    expect(code).toBe(2)
    expect(io.stderr.text()).toContain('It is a broken link.')
  })

  test('refuses an output folder it cannot read', async () => {
    const out = path.join(dir, 'plain.txt')
    fs.writeFileSync(out, 'not a folder')
    const { code, io } = await run([spec, '--out', out])
    expect(code).toBe(2)
    expect(io.stderr.text()).toContain(`plain.txt cannot be the output folder.`)
  })
})

describe('statechartMain failures from the child processes', () => {
  test('reports a worker that cannot start, skips spawning janitor, and removes its folders', async () => {
    scriptWorker(() => undefined)
    let workerFolders: string[] = []
    fake.spawn.mockImplementationOnce((_file: string, args: string[], options?: childProcess.SpawnOptions) => {
      const at = args.findIndex((arg) => arg.endsWith('worker.ts'))
      workerFolders = [args[at + 2] ?? '', options?.env?.TMPDIR ?? '']
      const failed = new FakeChild(undefined)
      setTimeout(() => failed.emit('error', new Error('spawn missing-node ENOENT')), 0)
      return failed
    })
    const { code, io } = await run([spec])
    expect(code).toBe(2)
    expect(io.stderr.text()).toMatch(/spawn missing-node ENOENT/)
    expect(janitors).toHaveLength(0)
    for (const folder of workerFolders) expect(folder !== '' && !fs.existsSync(folder)).toBe(true)
  })

  test('reports a janitor that exits before the worker', async () => {
    scriptWorker(() => undefined)
    fake.spawn.mockImplementation((_file: string, args: string[]) => {
      const at = args.findIndex((arg) => arg.endsWith('worker.ts'))
      if (at !== -1) {
        const worker = new FakeChild(WORKER_PID)
        workers.push(worker)
        return worker
      }
      const janitor = new FakeChild(JANITOR_PID)
      janitors.push(janitor)
      setTimeout(() => janitor.exit(0, null), 0)
      return janitor
    })
    const { code, io } = await run([spec])
    expect(code).toBe(2)
    expect(io.stderr.text()).toBe('Janitor exited unexpectedly (0).\n')
  })

  test('says which signal killed the worker', async () => {
    scriptWorker((worker) => worker.exit(null, 'SIGTERM'))
    const { code, io } = await run([spec])
    expect(code).toBe(2)
    expect(io.stderr.text()).toBe('SIGTERM killed the check, so the command wrote nothing.\n')
  })

  test('writes nothing when the worker fails', async () => {
    scriptWorker((worker) => worker.exit(2, null))
    const { code, io } = await run([spec])
    expect(code).toBe(2)
    expect(io.stdout.text()).toBe('')
    expect(io.stderr.text()).toBe('')
  })

  test('writes nothing when the worker leaves no output', async () => {
    scriptWorker((worker) => worker.exit(0, null))
    const { code, io } = await run([spec])
    expect(code).toBe(2)
    expect(io.stdout.text()).toBe('')
  })
})

describe('statechartMain output', () => {
  test('publishes the staged folder and prints the report', async () => {
    const out = path.join(dir, 'nested', 'deep', 'out')
    scriptWorker((worker, stage) => {
      fs.mkdirSync(path.join(stage, 'done'))
      fs.writeFileSync(path.join(stage, 'done', 'report.md'), '# M\n')
      worker.exit(0, null)
    })
    const { code, io } = await run([spec, '--out', out])
    expect(code).toBe(0)
    expect(io.stdout.text()).toBe(`# M\n\nWrote ${out}\n`)
    expect(fs.readFileSync(path.join(out, 'report.md'), 'utf8')).toBe('# M\n')
    expect(fs.existsSync(janitorArgs.at(-2) ?? '')).toBe(false)
    expect(fs.existsSync(janitorArgs.at(-1) ?? '')).toBe(false)
  })

  test('returns the verdict of a check that broke a rule', async () => {
    scriptWorker((worker, stage) => {
      fs.mkdirSync(path.join(stage, 'done'))
      fs.writeFileSync(path.join(stage, 'done', 'report.md'), '# M\n')
      worker.exit(1, null)
    })
    const { code } = await run([spec])
    expect(code).toBe(1)
  })

  test('refuses a folder that appeared while the check ran', async () => {
    const out = path.join(dir, 'out')
    scriptWorker((worker, stage) => {
      fs.mkdirSync(path.join(stage, 'done'))
      fs.writeFileSync(path.join(stage, 'done', 'report.md'), '# M\n')
      fs.mkdirSync(out)
      fs.writeFileSync(path.join(out, 'late.txt'), 'mine')
      worker.exit(0, null)
    })
    const { code, io } = await run([spec, '--out', out])
    expect(code).toBe(2)
    expect(io.stderr.text()).toContain(`${path.join(out, 'late.txt')} appeared while the check ran`)
    expect(fs.readdirSync(out)).toStrictEqual(['late.txt'])
    expect(fs.readFileSync(path.join(out, 'late.txt'), 'utf8')).toBe('mine')
  })
})

describe('statechartMain publication on Windows', () => {
  beforeEach(() => {
    const platform = process.platform
    Object.defineProperty(process, 'platform', { value: 'win32' })
    onTestFinished(() => {
      Object.defineProperty(process, 'platform', { value: platform })
    })
  })

  test.each([
    { scenario: 'empty', code: 0, entries: ['report.md'], contents: '# M\n', error: /^$/ },
    { scenario: 'occupied', code: 2, entries: ['late.txt'], contents: 'mine', error: /late\.txt appeared/ },
    { scenario: 'replaced', code: 2, entries: [], contents: '', error: /changed while the check ran/ },
    { scenario: 'denied', code: 2, entries: [], contents: '', error: /EPERM: rename denied/ }
  ])('publishes only to its $scenario destination when rename cannot replace directories', async (expected) => {
    const { scenario } = expected
    const out = path.join(dir, 'out')
    fs.mkdirSync(out)
    const dest = fs.realpathSync(out)
    const rename = fs.renameSync.bind(fs)
    let replacement: bigint | undefined
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (to === dest && (scenario === 'denied' || fs.existsSync(to)))
        throw Object.assign(new Error('EPERM: rename denied'), { code: 'EPERM' })
      rename(from, to)
    })
    scriptWorker((worker, stage) => {
      fs.mkdirSync(path.join(stage, 'done'))
      fs.writeFileSync(path.join(stage, 'done', 'report.md'), '# M\n')
      if (scenario === 'occupied') fs.writeFileSync(path.join(out, 'late.txt'), 'mine')
      if (scenario === 'replaced') {
        fs.renameSync(out, path.join(dir, 'original-out'))
        fs.mkdirSync(out)
        replacement = fs.statSync(out, { bigint: true }).ino
      }
      worker.exit(0, null)
    })

    const { code, io } = await run([spec, '--out', out])
    expect(code, io.stderr.text()).toBe(expected.code)
    expect(io.stdout.text()).toBe(expected.code === 0 ? `# M\n\nWrote ${out}\n` : '')
    expect(io.stderr.text()).toMatch(expected.error)
    expect(fs.readdirSync(out)).toStrictEqual(expected.entries)
    const [file] = expected.entries
    expect(file === undefined ? '' : fs.readFileSync(path.join(out, file), 'utf8')).toBe(expected.contents)
    expect(scenario === 'replaced' ? fs.statSync(out, { bigint: true }).ino : undefined).toBe(replacement)
  })
})

describe('statechartMain publication and cancellation', () => {
  for (const occupied of [true, false]) {
    test(`preserves ${occupied ? 'a late occupant' : 'an unrelated permission error'} on EPERM`, async () => {
      const out = path.join(dir, 'out')
      const rename = fs.renameSync.bind(fs)
      vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
        if (to === out) throw Object.assign(new Error('EPERM: permission denied'), { code: 'EPERM' })
        return rename(from, to)
      })
      scriptWorker((worker, stage) => {
        fs.mkdirSync(path.join(stage, 'done'))
        fs.writeFileSync(path.join(stage, 'done', 'report.md'), '# M\n')
        if (occupied) {
          fs.mkdirSync(out)
          fs.writeFileSync(path.join(out, 'late.txt'), 'mine')
        }
        worker.exit(0, null)
      })
      const { code, io } = await run([spec, '--out', out])
      expect(code).toBe(2)
      expect(io.stdout.text()).toBe('')
      expect(io.stderr.text()).toBe(
        occupied
          ? `${path.join(out, 'late.txt')} appeared while the check ran, so the command wrote nothing. Pass --out with a new folder.\n`
          : 'EPERM: permission denied\n'
      )
      expect(fs.existsSync(out)).toBe(occupied)
      expect(occupied ? fs.readdirSync(out) : []).toStrictEqual(occupied ? ['late.txt'] : [])
      expect(occupied ? fs.readFileSync(path.join(out, 'late.txt'), 'utf8') : '').toBe(occupied ? 'mine' : '')
    })
  }

  test('stops on SIGINT and cleans up the worker', async () => {
    scriptWorker(() => undefined)
    const stop = createStopSignal()
    const io = { stdout: capture(), stderr: capture() }
    const running = statechartMain([spec], io, stop)
    await new Promise((resolve) => setTimeout(resolve, 0))
    stop.trigger('SIGINT')
    await expect(running).resolves.toBe(SIGINT_EXIT)
    expect(io.stderr.text()).toBe('SIGINT stopped the check, so the command wrote nothing.\n')
    expect(fake.killGroup).toHaveBeenCalled()
  })
})

describe('statechartMain edge cases', () => {
  test('fails with a clear error when no ancestor folder of --out exists', async () => {
    const out = path.join(dir, 'nonexistent', 'out')
    const exists = fs.existsSync.bind(fs)
    vi.spyOn(fs, 'existsSync').mockImplementation((p) => (p === config ? exists(p) : false))
    const { code, io } = await run([spec, '--out', out])
    expect(code).toBe(2)
    expect(io.stderr.text()).toMatch(/Cannot find an existing parent folder/)
  })

  test('ignores EPIPE/ERR_STREAM_DESTROYED on janitor stdin but cleans up on other errors', async () => {
    scriptWorker((_worker, stage) => {
      const onError: unknown = janitors[0]?.stdin.on.mock.calls.find(([event]) => event === 'error')?.[1]
      if (typeof onError !== 'function') throw new Error('expected janitor stdin error handler')
      onError(Object.assign(new Error('epipe'), { code: 'EPIPE' }))
      onError(Object.assign(new Error('destroyed'), { code: 'ERR_STREAM_DESTROYED' }))
      onError(Object.assign(new Error('boom'), { code: 'EIO' }))
      fs.mkdirSync(path.join(stage, 'done'))
      fs.writeFileSync(path.join(stage, 'done', 'report.md'), '# M\n')
    })
    const out = path.join(dir, 'out')
    const { code, io } = await run([spec, '--out', out])
    expect(code).toBe(2)
    expect(io.stderr.text()).toBe('boom\n')
    expect(fs.existsSync(out)).toBe(false)
  })
})

const trackJanitorKill = (janitor: FakeChild) =>
  vi.spyOn(janitor, 'kill').mockImplementation((signal) => {
    janitor.exit(null, signal)
  })

const scriptCleanupCase = (onWorker?: (worker: FakeChild, stageDir: string) => void) => {
  const state: {
    stageDir: string
    tmpDir: string
    janitorKillSpy: ReturnType<typeof trackJanitorKill> | undefined
  } = { stageDir: '', tmpDir: '', janitorKillSpy: undefined }
  fake.spawn.mockImplementation((_file: string, args: string[], options?: childProcess.SpawnOptions) => {
    const at = args.findIndex((arg) => arg.endsWith('worker.ts'))
    if (at !== -1) {
      state.stageDir = args[at + 2] ?? ''
      state.tmpDir = options?.env?.TMPDIR ?? ''
      const worker = new FakeChild(WORKER_PID)
      workers.push(worker)
      onWorker?.(worker, state.stageDir)
      return worker
    }
    const janitor = new FakeChild(JANITOR_PID)
    state.janitorKillSpy = trackJanitorKill(janitor)
    janitors.push(janitor)
    if (!onWorker) setTimeout(() => janitor.exit(0, null), 0)
    return janitor
  })
  return state
}

describe('statechartMain cleanup failures', () => {
  test('clears staging, temp, and janitor without erasing the primary error when killGroup fails', async () => {
    const state = scriptCleanupCase()
    fake.killGroup.mockRejectedValue(Object.assign(new Error('kill EPERM'), { code: 'EPERM' }))
    const { code, io } = await run([spec])
    expect(code).toBe(2)
    expect(io.stderr.text()).toBe('Janitor exited unexpectedly (0).; kill EPERM\n')
    expect(state.stageDir !== '' && !fs.existsSync(state.stageDir)).toBe(true)
    expect(state.tmpDir !== '' && !fs.existsSync(state.tmpDir)).toBe(true)
    expect(state.janitorKillSpy).toHaveBeenCalledWith('SIGKILL')
  })

  test('clears staging, temp, and janitor when killGroup fails in finally after conclude', async () => {
    const state = scriptCleanupCase((worker, stageDir) => {
      setTimeout(() => {
        fs.mkdirSync(path.join(stageDir, 'done'))
        fs.writeFileSync(path.join(stageDir, 'done', 'report.md'), '# M\n')
        worker.exit(0, null)
      }, 0)
    })
    const originalPlatform = process.platform
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true })
    onTestFinished(() => {
      Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true })
    })
    fake.killGroup.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('finally kill failed'))
    const { code, io } = await run([spec, '--out', path.join(dir, 'out')])
    expect(code).toBe(2)
    expect(io.stderr.text()).toBe('finally kill failed\n')
    expect(fs.existsSync(state.stageDir)).toBe(false)
    expect(fs.existsSync(state.tmpDir)).toBe(false)
    expect(state.janitorKillSpy).toHaveBeenCalledWith('SIGKILL')
  })
})
