import assert from 'node:assert/strict'
import type * as childProcess from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { LEAN_OUTPUT_LIMIT } from '../../../skills/statechart/scripts/lean/child.ts'
import { compileLean } from '../../../skills/statechart/scripts/lean/pipeline.ts'
import { extractFacts, extractFactsBatch, relocatableFactsFile } from '../../../skills/statechart/scripts/lean/run.ts'
import { type Call, fakeProcesses, type Reply, spawnMock } from './fake-spawn.ts'
import { corpusDir, loadFacts, readFixture } from './lean-fixtures.ts'

vi.mock('node:child_process', async (original) => {
  const { spawnMock: mock } = await import('./fake-spawn.ts')
  return { ...(await original<typeof childProcess>()), spawn: mock }
})

const BANNER = 'Lean (version 4.34.1, x86_64-unknown-linux-gnu, Release)'
const EXE = process.platform === 'win32' ? '.exe' : ''
const RUN_ARGS_BEFORE_THEOREMS = 5

const dirs: string[] = []
let work: string
let sysroot: string
let leanFile: string

const tempDir = () => {
  const made = fs.mkdtempSync(path.join(os.tmpdir(), 'statechart-lean-extract-'))
  dirs.push(made)
  return made
}

const factsLine = (name: string) => JSON.stringify(JSON.parse(readFixture(name, 'facts.json')))

beforeEach(() => {
  work = tempDir()
  sysroot = path.join(work, 'sysroot')
  fs.mkdirSync(path.join(sysroot, 'bin'), { recursive: true })
  for (const name of ['lean', 'lake']) fs.writeFileSync(path.join(sysroot, 'bin', `${name}${EXE}`), '')
  leanFile = path.join(work, 'Clean.lean')
  fs.writeFileSync(leanFile, 'theorem t : True := trivial\n')
  vi.stubEnv('LEAN_SYSROOT', sysroot)
  vi.stubEnv('STATECHART_LEAN_REPLAY', '')
  vi.stubEnv('STATECHART_LEAN_EXTRACT_CMD', '')
})

afterEach(() => {
  spawnMock.mockReset()
  for (const made of dirs.splice(0)) fs.rmSync(made, { recursive: true, force: true })
})

const fakeLean = (options: { lines: string[]; extractor?: Partial<Reply>; lake?: Reply }) =>
  fakeProcesses((call: Call) => {
    if (call.args[0] === '--version') return { stdout: BANNER }
    if (call.args[0] === 'setup-file') return options.lake ?? { stdout: '{"name":"Clean"}\n' }
    return {
      before: () => fs.writeFileSync(call.args[3] ?? '', options.lines.join('\n')),
      ...options.extractor
    }
  })

const extractorCall = (calls: readonly Call[]) => calls.find((c) => c.args[0] === '--run')

describe('extractFactsBatch', () => {
  test('returns nothing without running anything when no theorem is named', async () => {
    const { calls } = fakeLean({ lines: [] })
    await expect(extractFactsBatch({ file: leanFile, theorems: [] })).resolves.toStrictEqual([])
    expect(calls).toStrictEqual([])
  })

  test('runs Extract.lean on a standalone file with a bare setup and parses one fact per theorem', async () => {
    const { calls } = fakeLean({ lines: [factsLine('Clean'), '', factsLine('Clean')] })
    const facts = await extractFactsBatch({ file: leanFile, theorems: ['main', 'main'] })
    expect(facts.map((f) => [f.target, f.file])).toStrictEqual([
      ['Clean.main', leanFile],
      ['Clean.main', leanFile]
    ])
    const run = extractorCall(calls)
    expect(run?.file).toBe(path.join(sysroot, 'bin', `lean${EXE}`))
    expect(run?.args[1]).toMatch(/Extract\.lean$/)
    expect(run?.args.slice(RUN_ARGS_BEFORE_THEOREMS - 1)).toStrictEqual(['Clean.lean', 'main', 'main'])
    expect(run?.cwd).toBe(work)
    expect(calls.some((c) => c.args[0] === 'setup-file')).toBe(false)
  })

  test('asks Lake for the file setup inside a Lake package with a ./ prefix', async () => {
    fs.writeFileSync(path.join(work, 'lakefile.toml'), '')
    const { calls } = fakeLean({ lines: [factsLine('Clean')] })
    await extractFactsBatch({ file: leanFile, theorems: ['main'] })
    const setup = calls.find((c) => c.args[0] === 'setup-file')
    expect(setup?.file).toBe(path.join(sysroot, 'bin', `lake${EXE}`))
    expect(setup?.args).toStrictEqual(['setup-file', './Clean.lean'])
  })

  test('prefixes leading-dash filenames with ./ in lake setup-file', async () => {
    fs.writeFileSync(path.join(work, 'lakefile.toml'), '')
    const dashFile = path.join(work, '-flag.lean')
    fs.writeFileSync(dashFile, 'theorem t : True := trivial\n')
    const { calls } = fakeLean({ lines: [factsLine('Clean')] })
    await extractFactsBatch({ file: dashFile, theorems: ['main'] })
    const setup = calls.find((c) => c.args[0] === 'setup-file')
    expect(setup?.args).toStrictEqual(['setup-file', './-flag.lean'])
  })
})

describe('extractFactsBatch failures', () => {
  test.each([
    [
      'its stderr',
      { status: 1, stderr: 'no package here\n' },
      /lake setup-file failed for Clean\.lean \(exit 1\):\nno package here/
    ],
    ['its stdout', { status: 2, stdout: 'plain failure\n' }, /\(exit 2\):\nplain failure/]
  ])('reports a failing lake setup-file with %s', async (_name, lake, message) => {
    fs.writeFileSync(path.join(work, 'lakefile.lean'), '')
    fakeLean({ lines: [], lake })
    await expect(extractFactsBatch({ file: leanFile, theorems: ['main'] })).rejects.toThrow(message)
  })

  test.each([
    ['stderr', { status: 1, stderr: 'elaboration failed\n' }, /^elaboration failed$/],
    ['the exit code', { status: 3 }, /^Extract\.lean failed with exit 3\.$/]
  ])('reports a failing extractor through %s', async (_name, extractor, message) => {
    fakeLean({ lines: [], extractor })
    await expect(extractFactsBatch({ file: leanFile, theorems: ['main'] })).rejects.toThrow(message)
  })

  test('rejects an extractor that returns the wrong number of results', async () => {
    fakeLean({ lines: [factsLine('Clean'), factsLine('Clean')] })
    await expect(extractFactsBatch({ file: leanFile, theorems: ['main'] })).rejects.toThrow(
      /Extract\.lean returned 2 results for 1 theorems in Clean\.lean/
    )
  })

  test('treats a missing output file as no results', async () => {
    fakeLean({ lines: [], extractor: { before: () => undefined } })
    await expect(extractFactsBatch({ file: leanFile, theorems: ['main'] })).rejects.toThrow(/returned 0 results/)
  })

  test('removes its temporary folder and rejects a missing Lean file', async () => {
    const { calls } = fakeLean({ lines: [factsLine('Clean')] })
    await extractFactsBatch({ file: leanFile, theorems: ['main'] })
    const output = extractorCall(calls)?.args[3]
    assert(output)
    expect(fs.existsSync(path.dirname(output))).toBe(false)
    await expect(extractFactsBatch({ file: path.join(work, 'Nope.lean'), theorems: ['main'] })).rejects.toThrow(
      /Cannot find Lean file .*Nope\.lean/
    )
  })

  test('refuses an unsupported lean-toolchain pin before running Lean', async () => {
    fs.writeFileSync(path.join(work, 'lean-toolchain'), 'leanprover/lean4:v4.32.2\n')
    const { calls } = fakeLean({ lines: [] })
    await expect(extractFactsBatch({ file: leanFile, theorems: ['main'] })).rejects.toThrow(
      /Unsupported Lean toolchain v4\.32\.2/
    )
    expect(calls).toStrictEqual([])
  })
})

test('refuses to read oversized replay facts', async () => {
  const file = path.join(work, 'oversized.json')
  fs.writeFileSync(file, '')
  fs.truncateSync(file, LEAN_OUTPUT_LIMIT + 1)
  vi.stubEnv('STATECHART_LEAN_REPLAY', file)
  await expect(extractFacts({ file: leanFile, theorem: 'main' })).rejects.toThrow(/within the output limit/)
})

describe('recorded facts replay', () => {
  test('replays recorded facts from a folder or a file', async () => {
    const file = path.join(corpusDir('Clean'), 'Clean.lean')
    vi.stubEnv('STATECHART_LEAN_REPLAY', corpusDir('Clean'))
    await expect(extractFacts({ file, theorem: 'main' })).resolves.toStrictEqual(loadFacts('Clean'))
    vi.stubEnv('STATECHART_LEAN_REPLAY', path.join(corpusDir('Clean'), 'facts.json'))
    await expect(extractFacts({ file, theorem: 'Clean.main' })).resolves.toStrictEqual(loadFacts('Clean'))
  })

  test.each([
    ['theorem', 'recorded', 'Clean.lean', 'other'],
    ['qualified theorem with the same name', 'recorded', 'Clean.lean', 'Other.main'],
    ['file', 'other', 'Elsewhere.lean', 'main'],
    ['file with the same basename', 'other', 'Clean.lean', 'Clean.main']
  ])('rejects replayed facts for another %s', async (_name, location, name, theorem) => {
    vi.stubEnv('STATECHART_LEAN_REPLAY', corpusDir('Clean'))
    const file = path.join(location === 'recorded' ? corpusDir('Clean') : work, name)
    await expect(extractFacts({ file, theorem })).rejects.toThrow(
      /STATECHART_LEAN_REPLAY facts \(Clean\.lean Clean\.main\) do not match requested/
    )
  })

  test('rethrows non-ENOENT errors when resolving replay source paths', async () => {
    vi.stubEnv('STATECHART_LEAN_REPLAY', corpusDir('Clean'))
    const spy = vi.spyOn(fs, 'realpathSync').mockImplementation(() => {
      throw Object.assign(new Error('permission denied'), { code: 'EACCES' })
    })
    try {
      await expect(
        extractFacts({ file: path.join(corpusDir('Clean'), 'Clean.lean'), theorem: 'main' })
      ).rejects.toThrow('permission denied')
    } finally {
      spy.mockRestore()
    }
  })
})

describe('live extraction', () => {
  test('runs a custom extractor command through node and parses its output', async () => {
    vi.stubEnv('STATECHART_LEAN_EXTRACT_CMD', path.join(work, 'extract.mjs'))
    const { calls } = fakeProcesses(() => ({ stdout: readFixture('Clean', 'facts.json') }))
    await expect(extractFacts({ file: leanFile, theorem: 'main' })).resolves.toStrictEqual({
      ...loadFacts('Clean'),
      file: leanFile
    })
    expect(calls[0]).toMatchObject({
      file: process.execPath,
      args: ['--', path.join(work, 'extract.mjs'), leanFile, 'main']
    })
  })

  test.each([
    ['stderr', { status: 1, stderr: 'custom failure\n' }, /^custom failure$/],
    ['the exit code', { status: 4 }, /^Extractor exited 4\.$/]
  ])('reports a failing custom extractor through %s', async (_name, reply, message) => {
    vi.stubEnv('STATECHART_LEAN_EXTRACT_CMD', path.join(work, 'extract.mjs'))
    fakeProcesses(() => reply)
    await expect(extractFacts({ file: leanFile, theorem: 'main' })).rejects.toThrow(message)
  })

  test('extracts through the real toolchain path when nothing is overridden', async () => {
    fakeLean({ lines: [factsLine('Clean')] })
    await expect(extractFacts({ file: leanFile, theorem: 'main' })).resolves.toStrictEqual({
      ...loadFacts('Clean'),
      file: leanFile
    })
  })

  test('stops on an aborted signal without starting Lean', async () => {
    const { calls } = fakeLean({ lines: [factsLine('Clean')] })
    await expect(extractFacts({ file: leanFile, theorem: 'main', signal: AbortSignal.abort() })).rejects.toThrow()
    expect(calls).toStrictEqual([])
  })

  test('rejects a missing Lean file and an unsupported pin even for a custom extractor', async () => {
    vi.stubEnv('STATECHART_LEAN_EXTRACT_CMD', path.join(work, 'extract.mjs'))
    await expect(extractFacts({ file: path.join(work, 'Nope.lean'), theorem: 't' })).rejects.toThrow(
      /Cannot find Lean file/
    )
    fs.writeFileSync(path.join(work, 'lean-toolchain'), '4.32.2\n')
    await expect(extractFacts({ file: leanFile, theorem: 't' })).rejects.toThrow(/Unsupported Lean toolchain/)
  })
})

describe('published live facts', () => {
  test.each([
    ['Extract.lean', () => fakeLean({ lines: [factsLine('Clean')] })],
    [
      'a custom extractor',
      () => {
        vi.stubEnv('STATECHART_LEAN_EXTRACT_CMD', path.join(work, 'extract.mjs'))
        return fakeProcesses(() => ({ stdout: readFixture('Clean', 'facts.json') }))
      }
    ]
  ])('published facts from %s replay from a separate output folder without Lean', async (_name, extractor) => {
    const { calls } = extractor()
    const facts = await extractFacts({ file: leanFile, theorem: 'main' })
    expect(facts).toStrictEqual({ ...loadFacts('Clean'), file: leanFile })

    const out = tempDir()
    for (const [name, text] of compileLean(facts).files) fs.writeFileSync(path.join(out, name), text)
    const ran = calls.length
    fs.rmSync(sysroot, { recursive: true })
    vi.stubEnv('STATECHART_LEAN_EXTRACT_CMD', '')
    vi.stubEnv('STATECHART_LEAN_REPLAY', out)
    await expect(extractFacts({ file: leanFile, theorem: 'main' })).resolves.toStrictEqual(facts)
    expect(calls).toHaveLength(ran)
  })

  test('publishes relocatable facts.file relative to the final output folder and replays after relocation', async () => {
    const pkg = path.join(work, 'pkg')
    fs.mkdirSync(pkg)
    const source = path.join(pkg, 'Clean.lean')
    fs.writeFileSync(source, 'theorem main : True := trivial\n')
    const out = path.join(pkg, 'nested', 'out')
    const otherSource = path.join(work, 'other', 'Clean.lean')
    fs.mkdirSync(path.dirname(otherSource), { recursive: true })
    fs.writeFileSync(otherSource, 'theorem main : True := trivial\n')

    fakeLean({ lines: [factsLine('Clean')] })
    const facts = await extractFacts({ file: source, theorem: 'main' })
    const publishedFile = relocatableFactsFile(out, facts.file)
    expect(publishedFile).toBe(path.join('..', '..', 'Clean.lean'))

    fs.mkdirSync(out, { recursive: true })
    const compiled = compileLean(facts, { factsFile: publishedFile, reportFile: 'Clean.lean' })
    for (const [name, text] of compiled.files) fs.writeFileSync(path.join(out, name), text)
    expect(compiled.report).toMatch(/File: `Clean\.lean`/)

    const relocated = path.join(work, 'moved-pkg')
    fs.renameSync(pkg, relocated)
    vi.stubEnv('STATECHART_LEAN_REPLAY', path.join(relocated, 'nested', 'out'))
    await expect(extractFacts({ file: path.join(relocated, 'Clean.lean'), theorem: 'main' })).resolves.toMatchObject({
      file: publishedFile,
      target: 'Clean.main'
    })
    await expect(extractFacts({ file: otherSource, theorem: 'main' })).rejects.toThrow(/do not match requested/)
  })
})
