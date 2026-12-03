import fs from 'node:fs'
import path from 'node:path'
import { SUPPORTED_LEAN } from './ir.ts'
import { runChild, type SpawnResult } from './child.ts'
import { assertSupportedLean, miseLeanTool, platformKeyOf } from './toolchain.ts'

export type PackageRoot = {
  dir: string
  hasLakefile: boolean
  toolchainFile: string | undefined
}

export function findPackageRoot(leanFile: string): PackageRoot {
  const start = path.dirname(path.resolve(leanFile))
  let cur = start
  let toolchainFile: string | undefined
  for (;;) {
    const tc = path.join(cur, 'lean-toolchain')
    if (!toolchainFile && fs.existsSync(tc)) toolchainFile = tc
    if (fs.existsSync(path.join(cur, 'lakefile.lean')) || fs.existsSync(path.join(cur, 'lakefile.toml'))) {
      return { dir: cur, hasLakefile: true, toolchainFile }
    }
    const parent = path.dirname(cur)
    if (parent === cur) return { dir: start, hasLakefile: false, toolchainFile }
    cur = parent
  }
}

export type Toolchain = {
  lean: string
  lake: string
  env: NodeJS.ProcessEnv
}

type Wanted = {
  pkgDir: string
  wanted: string
  signal: AbortSignal | undefined
}

const binName = (name: string): string => (process.platform === 'win32' ? `${name}.exe` : name)

const withBinDir = (binDir: string, baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv => {
  const sep = process.platform === 'win32' ? ';' : ':'
  const prev = baseEnv.PATH ?? ''
  return { ...baseEnv, ...Object.fromEntries([['PATH', prev ? `${binDir}${sep}${prev}` : binDir]]) }
}

const parseLeanVersionOutput = (text: string): string | undefined => {
  const m = text.match(/version\s+(\d+\.\d+\.\d+(?:-[A-Za-z0-9._-]+)?)/)
  return m ? `v${m[1]}` : undefined
}

const succeeded = (result: SpawnResult): boolean => result.status === 0 && !result.error

const isMissing = (result: SpawnResult): boolean =>
  result.error !== undefined && 'code' in result.error && result.error.code === 'ENOENT'

const throwIfAborted = (signal: AbortSignal | undefined) => {
  if (signal?.aborted) throw new Error('Lean toolchain resolution aborted.')
}

async function verifyLeanVersion(input: Wanted & { lean: string; env: NodeJS.ProcessEnv; source: string }) {
  throwIfAborted(input.signal)
  const probe = await runChild({
    file: input.lean,
    args: ['--version'],
    cwd: input.pkgDir,
    env: input.env,
    signal: input.signal
  })
  throwIfAborted(input.signal)
  if (!succeeded(probe)) {
    throw new Error(
      `${input.source} failed \`lean --version\`: ${probe.stderr.trim() || probe.error?.message || `exit ${probe.status}`}`
    )
  }
  const found = parseLeanVersionOutput(probe.stdout)
  if (found !== input.wanted) {
    throw new Error(`${input.source} is Lean ${found ?? 'unknown'}, but statechart requires ${input.wanted}.`)
  }
}

const binsIn = (binDir: string) => ({
  lean: path.join(binDir, binName('lean')),
  lake: path.join(binDir, binName('lake'))
})

async function fromSysroot(input: Wanted, sysroot: string): Promise<Toolchain> {
  const binDir = path.join(sysroot, 'bin')
  const { lean, lake } = binsIn(binDir)
  if (!fs.existsSync(lean) || !fs.existsSync(lake)) {
    throw new Error(`LEAN_SYSROOT=${sysroot} is missing bin/lean or bin/lake.`)
  }
  const env = withBinDir(binDir, process.env)
  await verifyLeanVersion({ ...input, lean, env, source: `LEAN_SYSROOT=${sysroot}` })
  return { lean, lake, env }
}

type PathResult =
  | { readonly toolchain: Toolchain; readonly error: undefined }
  | { readonly toolchain: undefined; readonly error: Error | undefined }

const probeError = (tool: string, command: string, probe: SpawnResult) =>
  new Error(
    `${tool} on PATH failed \`${command} --version\`: ${probe.stderr.trim() || probe.error?.message || `exit ${probe.status}`}`
  )

async function fromPath(input: Wanted): Promise<PathResult> {
  throwIfAborted(input.signal)
  const probe = (file: string) =>
    runChild({ file, args: ['--version'], cwd: input.pkgDir, env: process.env, signal: input.signal })
  const lean = await probe('lean')
  throwIfAborted(input.signal)
  if (!succeeded(lean)) {
    if (isMissing(lean)) return { toolchain: undefined, error: undefined }
    if (lean.error) throw probeError('Lean', 'lean', lean)
    return { toolchain: undefined, error: probeError('Lean', 'lean', lean) }
  }
  const found = parseLeanVersionOutput(lean.stdout)
  if (found !== input.wanted) {
    throw new Error(
      `Lean on PATH is ${found ?? 'unknown'}, but statechart requires ${input.wanted}. Set LEAN_SYSROOT to a ${input.wanted} toolchain.`
    )
  }
  const lake = await probe('lake')
  throwIfAborted(input.signal)
  if (!succeeded(lake)) {
    if (isMissing(lake)) return { toolchain: undefined, error: undefined }
    if (lake.error) throw probeError('Lake', 'lake', lake)
    return { toolchain: undefined, error: probeError('Lake', 'lake', lake) }
  }
  return { toolchain: { lean: 'lean', lake: 'lake', env: process.env }, error: undefined }
}

async function miseRoot(input: Wanted, toolSpec: string): Promise<string | undefined> {
  throwIfAborted(input.signal)
  const env = { ...process.env, ...Object.fromEntries([['MISE_CEILING_PATHS', input.pkgDir]]) }
  const mise = (...args: string[]) => runChild({ file: 'mise', args, cwd: input.pkgDir, env, signal: input.signal })
  let where = await mise('where', toolSpec)
  throwIfAborted(input.signal)
  if (where.status !== 0 && !where.error) {
    const installed = await mise('install', toolSpec)
    throwIfAborted(input.signal)
    if (installed.status !== 0) {
      const detail = installed.error?.message || installed.stderr.trim() || `exit ${installed.status}`
      throw new Error(`Cannot install Lean ${input.wanted} via mise: ${detail}`)
    }
    where = await mise('where', toolSpec)
    throwIfAborted(input.signal)
  }
  return succeeded(where) ? where.stdout.trim() : undefined
}

async function fromMise(input: Wanted): Promise<Toolchain | undefined> {
  const platform = platformKeyOf({ platform: process.platform, arch: process.arch })
  const toolSpec = platform ? miseLeanTool({ version: input.wanted, platform }) : undefined
  if (toolSpec === undefined) return undefined
  const root = await miseRoot(input, toolSpec)
  if (root === undefined) return undefined
  const candidates = [
    path.join(root, 'bin'),
    ...fs
      .readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => path.join(root, e.name, 'bin'))
  ]
  const binDir = candidates.find((dir) => {
    const bins = binsIn(dir)
    return fs.existsSync(bins.lean) && fs.existsSync(bins.lake)
  })
  if (binDir === undefined) return undefined
  const env = withBinDir(binDir, process.env)
  const { lean, lake } = binsIn(binDir)
  await verifyLeanVersion({ ...input, lean, env, source: `mise toolchain ${toolSpec}` })
  return { lean, lake, env }
}

/** Find a Lean toolchain at the supported version: `LEAN_SYSROOT`, then `PATH`, then a checksum-pinned mise install. */
export async function resolveToolchain(input: {
  pkgDir: string
  pinnedVersion: string | undefined
  signal: AbortSignal | undefined
}): Promise<Toolchain> {
  throwIfAborted(input.signal)
  const wanted = input.pinnedVersion ? assertSupportedLean(input.pinnedVersion) : SUPPORTED_LEAN
  const need: Wanted = { pkgDir: input.pkgDir, wanted, signal: input.signal }
  const sysroot = process.env.LEAN_SYSROOT
  if (sysroot) return fromSysroot(need, sysroot)
  const pathResult = await fromPath(need)
  if (pathResult.toolchain) return pathResult.toolchain
  try {
    const miseToolchain = await fromMise(need)
    if (miseToolchain) return miseToolchain
  } catch (error) {
    throwIfAborted(input.signal)
    if (!pathResult.error) throw error
    const detail = error instanceof Error ? error.message : String(error)
    throw new AggregateError([pathResult.error, error], `${pathResult.error.message}; ${detail}`, {
      cause: pathResult.error
    })
  }
  throwIfAborted(input.signal)
  if (pathResult.error) throw pathResult.error
  throw new Error(
    [`Cannot find Lean ${wanted}.`, 'Install elan (https://github.com/leanprover/elan) or set LEAN_SYSROOT.'].join('\n')
  )
}
