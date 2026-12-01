import type * as childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

import { statechartMain, USAGE } from '../../../src/skills/statechart/scripts/statechart.ts'

const fake = vi.hoisted(() => ({ spawn: vi.fn(), killGroup: vi.fn() }))

vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof childProcess>()),
  spawn: fake.spawn
}))

vi.mock('../../../src/skills/statechart/scripts/kill.ts', () => ({ killGroup: fake.killGroup }))

class FakeChild extends EventEmitter {
  readonly pid = 6_100
  exitCode: number | null = null
  signalCode: NodeJS.Signals | null = null
  readonly stdin = { write: vi.fn(), on: vi.fn() }

  exit(code: number) {
    this.exitCode = code
    this.emit('exit', code, null)
  }

  kill() {
    this.emit('exit', null, 'SIGKILL')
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

const dirs: string[] = []
let dir: string
let leanFile: string
let workerArgs: string[]

/** The worker "finishes" by writing a report into its stage folder and exiting with `code`. */
const scriptWorker = (code = 0) => {
  fake.spawn.mockImplementation((_file: string, args: string[]) => {
    const child = new FakeChild()
    const at = args.findIndex((arg) => arg.endsWith('worker.ts'))
    if (at === -1) return child
    workerArgs = args.slice(at + 1)
    setTimeout(() => {
      const stage = workerArgs[1] ?? ''
      fs.mkdirSync(path.join(stage, 'done'))
      fs.writeFileSync(path.join(stage, 'done', 'report.md'), '# Proof\n')
      child.exit(code)
    }, 0)
    return child
  })
}

const run = (args: string[]) => {
  const io = { stdout: capture(), stderr: capture() }
  return statechartMain(args, io).then((code) => ({ code, io }))
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'statechart-cli-lean-'))
  dirs.push(dir)
  leanFile = path.join(dir, 'Proof.lean')
  fs.writeFileSync(leanFile, 'theorem t : True := trivial\n')
  workerArgs = []
  fake.spawn.mockReset()
  fake.killGroup.mockReset()
  vi.stubEnv('STATECHART_LEAN_REPLAY', '')
})

afterEach(() => {
  for (const made of dirs.splice(0)) fs.rmSync(made, { recursive: true, force: true })
})

describe('statechartMain Lean arguments', () => {
  test.each([
    ['no theorem', (file: string) => [file], /^Give FILE\.lean and THEOREM\./],
    ['an extra argument', (file: string) => [file, 'a', 'b'], /^Give FILE\.lean and THEOREM\./],
    ['--config', (file: string) => [file, 't', '--config', 'x.cfg'], /^--config applies only to TLA\+ specs\./]
  ])('rejects %s and prints the usage', async (_name, args, message) => {
    const { code, io } = await run(args(leanFile))
    expect(code).toBe(2)
    expect(io.stderr.text()).toMatch(message)
    expect(io.stderr.text()).toContain(USAGE)
    expect(fake.spawn).not.toHaveBeenCalled()
  })

  test('rejects --tactics on a TLA+ spec', async () => {
    const { code, io } = await run([path.join(dir, 'Spec.tla'), '--tactics'])
    expect(code).toBe(2)
    expect(io.stderr.text()).toMatch(/^--tactics applies only to Lean files\./)
  })

  test('names the Lean file or view it cannot find before starting anything', async () => {
    const missing = await run([path.join(dir, 'Nope.lean'), 't'])
    expect(missing.io.stderr.text()).toBe(`Cannot find Lean file ${path.join(dir, 'Nope.lean')}.\n`)
    const noView = await run([leanFile, 't', '--view', path.join(dir, 'view.mjs')])
    expect(noView.io.stderr.text()).toBe(`Cannot find the view file ${path.join(dir, 'view.mjs')}.\n`)
    expect([missing.code, noView.code]).toStrictEqual([2, 2])
    expect(fake.spawn).not.toHaveBeenCalled()
  })

  test('does not need the Lean file when recorded facts are replayed', async () => {
    vi.stubEnv('STATECHART_LEAN_REPLAY', dir)
    scriptWorker()
    const out = path.join(dir, 'out')
    const { code } = await run([path.join(dir, 'Absent.lean'), 't', '--out', out])
    expect(code).toBe(0)
  })
})

describe('statechartMain Lean jobs', () => {
  test('starts the worker in Lean mode and publishes the report', async () => {
    scriptWorker()
    const out = path.join(dir, 'out')
    const { code, io } = await run([leanFile, 'Pkg.thm', '--out', out])
    expect(code).toBe(0)
    expect(workerArgs[0]).toBe('lean')
    expect(workerArgs.slice(2)).toStrictEqual([leanFile, 'Pkg.thm', '0'])
    expect(io.stdout.text()).toBe(`# Proof\n\nWrote ${out}\n`)
    expect(fs.readFileSync(path.join(out, 'report.md'), 'utf8')).toBe('# Proof\n')
  })

  test('passes --tactics and the view module to the worker and returns the audit verdict', async () => {
    scriptWorker(1)
    const view = path.join(dir, 'view.mjs')
    fs.writeFileSync(view, 'export const title = "T"\n')
    const { code } = await run([leanFile, 't', '--tactics', '--view', view, '--out', path.join(dir, 'out')])
    expect(code).toBe(1)
    expect(workerArgs.slice(2)).toStrictEqual([leanFile, 't', '1', view])
  })

  test.each([
    ['Pkg.sub.main', 'main-proof'],
    ['odd name/with*chars', 'odd_name_with_chars-proof']
  ])('writes theorem %s into %s beside the Lean file by default', async (theorem, folder) => {
    scriptWorker()
    const { code } = await run([leanFile, theorem])
    expect(code).toBe(0)
    expect(fs.readFileSync(path.join(dir, folder, 'report.md'), 'utf8')).toBe('# Proof\n')
  })
})
