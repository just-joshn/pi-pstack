import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { LEAN_OUTPUT_LIMIT, runChild } from './child.ts'
import { parseFacts } from './frontends/facts.ts'
import { type Facts, shortName } from './ir.ts'
import { findPackageRoot, type PackageRoot, resolveToolchain, type Toolchain } from './resolve.ts'
import { assertSupportedLean, parseLeanToolchain } from './toolchain.ts'

const bareSetup = (filePath: string): string => {
  const stem = path.basename(filePath, path.extname(filePath))
  return JSON.stringify({ name: stem, isModule: false, importArts: {}, dynlibs: [], plugins: [], options: {} })
}

const failure = (res: { stderr: string; stdout: string; error: Error | undefined }) =>
  res.error?.message || res.stderr.trim() || res.stdout.trim()

function readFactsFile(file: string) {
  const info = fs.statSync(file)
  if (!info.isFile() || info.size > LEAN_OUTPUT_LIMIT) throw Error('Lean facts must be a file within the output limit')
  return fs.readFileSync(file, 'utf8')
}

// facts.json is published in an output folder, and replay resolves relative names from that folder.
// Live facts therefore record the absolute source; recorded fixtures keep their relative names.
const withSource = (facts: Facts, absFile: string): Facts => ({ ...facts, file: absFile })

const pinnedVersionOf = (pkg: PackageRoot): string | undefined => {
  if (!pkg.toolchainFile) return undefined
  return assertSupportedLean(parseLeanToolchain(fs.readFileSync(pkg.toolchainFile, 'utf8')))
}

const readableFile = (file: string, original: string): string => {
  const absFile = path.resolve(file)
  if (!fs.existsSync(absFile)) throw new Error(`Cannot find Lean file ${original}.`)
  return absFile
}

async function setupJson(input: {
  pkg: PackageRoot
  absFile: string
  toolchain: Toolchain
  signal: AbortSignal | undefined
}): Promise<string> {
  if (!input.pkg.hasLakefile) return bareSetup(input.absFile)
  const rel = path.relative(input.pkg.dir, input.absFile)
  const target = rel.startsWith('.') || rel.startsWith('/') || path.isAbsolute(rel) ? rel : `./${rel}`
  const res = await runChild({
    file: input.toolchain.lake,
    args: ['setup-file', target],
    cwd: input.pkg.dir,
    env: input.toolchain.env,
    signal: input.signal
  })
  if (res.status !== 0) {
    throw new Error(`lake setup-file failed for ${rel} (exit ${res.status}):\n${failure(res)}`)
  }
  return res.stdout.trim()
}

async function runExtractor(input: {
  pkg: PackageRoot
  absFile: string
  toolchain: Toolchain
  theorems: readonly string[]
  setup: string
  signal: AbortSignal | undefined
}): Promise<Facts[]> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'statechart-lean-'))
  try {
    const setupPath = path.join(tmpDir, 'setup.json')
    const outPath = path.join(tmpDir, 'facts.ndjson')
    fs.writeFileSync(setupPath, input.setup, 'utf8')
    const extractor = path.join(import.meta.dirname, 'Extract.lean')
    const relFile = path.relative(input.pkg.dir, input.absFile) || path.basename(input.absFile)
    const res = await runChild({
      file: input.toolchain.lean,
      args: ['--run', extractor, setupPath, outPath, relFile, ...input.theorems],
      cwd: input.pkg.dir,
      env: input.toolchain.env,
      signal: input.signal
    })
    if (res.status !== 0) throw new Error(failure(res) || `Extract.lean failed with exit ${res.status}.`)
    const rawOut = fs.existsSync(outPath) ? readFactsFile(outPath) : ''
    const lines = rawOut
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
    if (lines.length !== input.theorems.length) {
      throw new Error(
        `Extract.lean returned ${lines.length} results for ${input.theorems.length} theorems in ${relFile}.`
      )
    }
    return lines.map((line) => withSource(parseFacts(line), input.absFile))
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}

export async function extractFactsBatch(input: {
  file: string
  theorems: readonly string[]
  signal?: AbortSignal | undefined
}): Promise<Facts[]> {
  if (input.theorems.length === 0) return []
  const absFile = readableFile(input.file, input.file)
  const pkg = findPackageRoot(absFile)
  const toolchain = await resolveToolchain({
    pkgDir: pkg.dir,
    pinnedVersion: pinnedVersionOf(pkg),
    signal: input.signal
  })
  const setup = await setupJson({ pkg, absFile, toolchain, signal: input.signal })
  return runExtractor({ pkg, absFile, toolchain, theorems: input.theorems, setup, signal: input.signal })
}

function replaySource(file: string) {
  const absolute = path.resolve(file)
  try {
    return path.join(fs.realpathSync(path.dirname(absolute)), path.basename(absolute))
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return absolute
    throw error
  }
}

const replayFacts = (replay: string, input: { file: string; theorem: string }): Facts => {
  const replayFile =
    fs.existsSync(replay) && fs.statSync(replay).isDirectory() ? path.join(replay, 'facts.json') : replay
  const facts = parseFacts(readFactsFile(replayFile))
  const expectedFile = replaySource(path.resolve(path.dirname(replayFile), facts.file))
  const target = input.theorem.includes('.') ? facts.target : shortName(facts.target)
  if (target !== input.theorem || expectedFile !== replaySource(input.file)) {
    throw new Error(
      `STATECHART_LEAN_REPLAY facts (${facts.file} ${facts.target}) do not match requested ${input.file} ${input.theorem}. Expected source at ${expectedFile}.`
    )
  }
  return facts
}

export async function extractFacts(input: {
  file: string
  theorem: string
  signal?: AbortSignal | undefined
}): Promise<Facts> {
  const replay = process.env.STATECHART_LEAN_REPLAY
  if (replay) return replayFacts(replay, input)

  const absFile = readableFile(input.file, input.file)
  const pkg = findPackageRoot(absFile)
  pinnedVersionOf(pkg)

  const customCmd = process.env.STATECHART_LEAN_EXTRACT_CMD
  if (customCmd) {
    const res = await runChild({
      file: process.execPath,
      args: ['--', customCmd, absFile, input.theorem],
      cwd: pkg.dir,
      env: process.env,
      signal: input.signal
    })
    if (res.status !== 0) throw new Error(res.error?.message || res.stderr.trim() || `Extractor exited ${res.status}.`)
    return withSource(parseFacts(res.stdout), absFile)
  }

  const [facts] = await extractFactsBatch({ file: absFile, theorems: [input.theorem], signal: input.signal })
  if (!facts) throw new Error('Extract.lean returned no result.')
  return facts
}
