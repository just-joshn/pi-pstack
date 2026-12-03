import type * as childProcess from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest'
import { LEAN_OUTPUT_LIMIT, runChild } from '../../../skills/statechart/scripts/lean/child.ts'
import { SUPPORTED_LEAN } from '../../../skills/statechart/scripts/lean/ir.ts'
import { findPackageRoot, resolveToolchain } from '../../../skills/statechart/scripts/lean/resolve.ts'
import {
  assertSupportedLean,
  miseLeanTool,
  parseLeanToolchain,
  platformKeyOf,
  SUPPORTED_RELEASES
} from '../../../skills/statechart/scripts/lean/toolchain.ts'
import leanPin from '../../../skills/statechart/scripts/lean/lean-pin.json' with { type: 'json' }
import { type Call, fakeProcesses, type Reply, spawnMock } from './fake-spawn.ts'

vi.mock('node:child_process', async (original) => {
  const { spawnMock: mock } = await import('./fake-spawn.ts')
  return { ...(await original<typeof childProcess>()), spawn: mock }
})

const LEAN_BANNER = 'Lean (version 4.34.1, x86_64-unknown-linux-gnu, commit abc, Release)'
const OLD_BANNER = 'Lean (version 4.32.2, x86_64-unknown-linux-gnu, Release)'
const exeOn = (platform: string) => (platform === 'win32' ? '.exe' : '')
const EXE = exeOn(process.platform)
const SEPARATOR = process.platform === 'win32' ? ';' : ':'

const dirs: string[] = []
const tempDir = () => {
  const made = fs.mkdtempSync(path.join(os.tmpdir(), 'statechart-lean-toolchain-'))
  dirs.push(made)
  return made
}

const touchBins = (binDir: string, exe = EXE) => {
  fs.mkdirSync(binDir, { recursive: true })
  for (const name of ['lean', 'lake']) fs.writeFileSync(path.join(binDir, `${name}${exe}`), '')
}

afterEach(() => {
  spawnMock.mockReset()
  for (const made of dirs.splice(0)) fs.rmSync(made, { recursive: true, force: true })
})

describe('toolchain pins', () => {
  test('lean-pin.json pins exactly the supported release for all four platforms', () => {
    expect(leanPin.version).toBe(SUPPORTED_LEAN)
    expect(Object.keys(SUPPORTED_RELEASES)).toStrictEqual([SUPPORTED_LEAN])
    expect(Object.keys(leanPin.assets).sort()).toStrictEqual([
      'darwin_aarch64',
      'darwin_x86_64',
      'linux_aarch64',
      'linux_x86_64'
    ])
    for (const asset of Object.values(leanPin.assets)) expect(asset.sha256).toMatch(/^[0-9a-f]{64}$/)
  })

  test.each([
    ['leanprover/lean4:v4.34.1\n', 'v4.34.1'],
    ['4.34.1\n', 'v4.34.1'],
    ['# pinned\n\nleanprover/lean4:4.34.1\n', 'v4.34.1']
  ])('parseLeanToolchain reads %j', (raw, expected) => {
    expect(parseLeanToolchain(raw)).toBe(expected)
  })

  test.each([
    ['', /lean-toolchain is empty/],
    ['# only a comment\n', /lean-toolchain is empty/],
    ['leanprover/lean4:\n', /Cannot read Lean version/]
  ])('parseLeanToolchain rejects %j', (raw, message) => {
    expect(() => parseLeanToolchain(raw)).toThrow(message)
  })

  test('only the pinned version is supported', () => {
    expect(assertSupportedLean(SUPPORTED_LEAN)).toBe(SUPPORTED_LEAN)
    expect(() => assertSupportedLean('v4.32.2')).toThrow(
      /Unsupported Lean toolchain v4\.32\.2\. statechart supports only v4\.34\.1/
    )
  })

  test.each([
    ['darwin', 'arm64', 'darwin_aarch64'],
    ['darwin', 'x64', 'darwin_x86_64'],
    ['linux', 'x64', 'linux_x86_64'],
    ['linux', 'arm64', 'linux_aarch64'],
    ['win32', 'x64', undefined],
    ['linux', 'riscv64', undefined]
  ])('maps platform %s and arch %s to %s', (platform, arch, expected) => {
    expect(platformKeyOf({ platform, arch })).toBe(expected)
  })

  test('miseLeanTool names a checksum-pinned download and refuses unknown versions', () => {
    expect(miseLeanTool({ version: SUPPORTED_LEAN, platform: 'linux_x86_64' })).toMatch(
      /^http:lean\[url=https:\/\/github\.com\/leanprover\/lean4\/releases\/download\/v4\.34\.1\/lean-4\.34\.1-linux\.zip,checksum=sha256:\w+\]@4\.34\.1$/
    )
    expect(miseLeanTool({ version: 'v4.32.2', platform: 'linux_x86_64' })).toBeUndefined()
  })
})

describe('runChild', () => {
  const input = { file: 'tool', args: ['--flag'], cwd: os.tmpdir(), env: {}, signal: undefined }

  test('collects output and the exit status', async () => {
    fakeProcesses(() => ({ stdout: 'out', stderr: 'err', status: 3 }))
    await expect(runChild(input)).resolves.toMatchObject({ status: 3, stdout: 'out', stderr: 'err', error: undefined })
  })

  test('kills a child when its combined output exceeds the capture budget', async () => {
    const { children } = fakeProcesses(() => ({ stdout: 'x'.repeat(LEAN_OUTPUT_LIMIT), stderr: 'more' }))
    await expect(runChild(input)).resolves.toMatchObject({
      status: null,
      error: new Error('Lean subprocess output limit exceeded')
    })
    expect(children[0]?.signals).toStrictEqual(['SIGKILL'])
  })

  test('reports a process that cannot start without rejecting', async () => {
    fakeProcesses(() => ({ startError: new Error('no such tool') }))
    await expect(runChild(input)).resolves.toMatchObject({ status: null, error: new Error('no such tool') })
  })

  test('keeps the exit status next to an error reported by a child that did start', async () => {
    fakeProcesses(() => ({ runtimeError: new Error('pipe broke'), stdout: 'partial' }))
    await expect(runChild(input)).resolves.toMatchObject({
      status: 0,
      stdout: 'partial',
      error: new Error('pipe broke')
    })
  })

  test('settles once when a child that failed to start also closes', async () => {
    fakeProcesses(() => ({ startError: new Error('no such tool'), closeAfterStartError: true }))
    await expect(runChild(input)).resolves.toMatchObject({ status: null, error: new Error('no such tool') })
  })

  test('reports a spawn that throws', async () => {
    spawnMock.mockImplementation(() => {
      throw new Error('spawn exploded')
    })
    await expect(runChild(input)).resolves.toMatchObject({ status: null, error: new Error('spawn exploded') })
  })

  test('starts nothing when the signal is already aborted', async () => {
    const { calls } = fakeProcesses(() => ({}))
    const result = await runChild({ ...input, signal: AbortSignal.abort() })
    expect(result).toMatchObject({ status: null, signal: 'SIGTERM', error: new Error('aborted') })
    expect(calls).toStrictEqual([])
  })

  test('kills a running child with SIGKILL when the signal aborts', async () => {
    const { children } = fakeProcesses(() => ({ hang: true }))
    const controller = new AbortController()
    const pending = runChild({ ...input, signal: controller.signal })
    await vi.waitFor(() => expect(children).toHaveLength(1))
    controller.abort()
    await expect(pending).resolves.toMatchObject({ status: null, signal: 'SIGKILL' })
    expect(children[0]?.signals).toStrictEqual(['SIGKILL'])
  })
})

describe('findPackageRoot', () => {
  test.each(['lakefile.lean', 'lakefile.toml'])(
    'stops at the nearest %s and finds the nearest lean-toolchain',
    (lakefile) => {
      const root = tempDir()
      const nested = path.join(root, 'A', 'B')
      fs.mkdirSync(nested, { recursive: true })
      fs.writeFileSync(path.join(root, lakefile), '')
      fs.writeFileSync(path.join(root, 'lean-toolchain'), 'x')
      fs.writeFileSync(path.join(root, 'A', 'lean-toolchain'), 'y')
      expect(findPackageRoot(path.join(nested, 'T.lean'))).toStrictEqual({
        dir: root,
        hasLakefile: true,
        toolchainFile: path.join(root, 'A', 'lean-toolchain')
      })
    }
  )

  test('falls back to the file folder when no Lake package encloses the file', () => {
    const root = tempDir()
    const found = findPackageRoot(path.join(root, 'T.lean'))
    expect(found.dir).toBe(root)
    expect(found.hasLakefile).toBe(false)
  })
})

const NEED = { pkgDir: os.tmpdir(), pinnedVersion: undefined, signal: undefined }

describe('resolveToolchain from LEAN_SYSROOT', () => {
  let sysroot: string
  beforeEach(() => {
    sysroot = tempDir()
    vi.stubEnv('LEAN_SYSROOT', sysroot)
  })

  const answer = (reply: Reply) => fakeProcesses(() => reply)

  test('uses a sysroot whose lean reports the pinned version and puts its bin first on PATH', async () => {
    touchBins(path.join(sysroot, 'bin'))
    vi.stubEnv('PATH', 'previous')
    answer({ stdout: LEAN_BANNER })
    const found = await resolveToolchain(NEED)
    expect(found.lean).toBe(path.join(sysroot, 'bin', `lean${EXE}`))
    expect(found.lake).toBe(path.join(sysroot, 'bin', `lake${EXE}`))
    expect(found.env.PATH).toBe(`${path.join(sysroot, 'bin')}${SEPARATOR}previous`)
  })

  test('uses only the bin folder as PATH when the environment has none', async () => {
    touchBins(path.join(sysroot, 'bin'))
    vi.stubEnv('PATH', '')
    answer({ stdout: LEAN_BANNER })
    expect((await resolveToolchain(NEED)).env.PATH).toBe(path.join(sysroot, 'bin'))
  })

  test('rejects a sysroot without lean and lake', async () => {
    await expect(resolveToolchain(NEED)).rejects.toThrow(/is missing bin\/lean or bin\/lake/)
  })

  test('rejects a sysroot with another Lean version before running anything else', async () => {
    touchBins(path.join(sysroot, 'bin'))
    const { calls } = answer({ stdout: OLD_BANNER })
    await expect(resolveToolchain(NEED)).rejects.toThrow(/is Lean v4\.32\.2, but statechart requires v4\.34\.1/)
    expect(calls).toHaveLength(1)
  })

  test.each([
    ['stderr', { stderr: 'broken install\n', status: 1 }, /failed `lean --version`: broken install/],
    ['the start error', { startError: new Error('EACCES') }, /failed `lean --version`: EACCES/],
    ['the exit code', { status: 7 }, /failed `lean --version`: exit 7/]
  ])('rejects a sysroot whose lean cannot report its version (%s)', async (_name, reply, message) => {
    touchBins(path.join(sysroot, 'bin'))
    answer(reply)
    await expect(resolveToolchain(NEED)).rejects.toThrow(message)
  })

  test('a lean-toolchain pin of another version is refused before any process runs', async () => {
    const { calls } = answer({ stdout: LEAN_BANNER })
    await expect(resolveToolchain({ ...NEED, pinnedVersion: 'v4.32.2' })).rejects.toThrow(/Unsupported Lean toolchain/)
    expect(calls).toStrictEqual([])
  })
})

const miseSpec = (version = SUPPORTED_LEAN) => {
  const spec = miseLeanTool({ version, platform: 'linux_x86_64' })
  return spec ?? ''
}

const platformStub = (platform: string, arch: string) => {
  const original = { platform: process.platform, arch: process.arch }
  Object.defineProperty(process, 'platform', { value: platform, configurable: true })
  Object.defineProperty(process, 'arch', { value: arch, configurable: true })
  onTestFinished(() => {
    Object.defineProperty(process, 'platform', { value: original.platform, configurable: true })
    Object.defineProperty(process, 'arch', { value: original.arch, configurable: true })
  })
  return { exe: exeOn(platform) }
}

const enoent = (file: string): Reply => ({
  startError: Object.assign(new Error(`spawn ${file} ENOENT`), { code: 'ENOENT' })
})

const byFile = (rules: Record<string, (call: Call) => Reply>) =>
  fakeProcesses((call) => rules[call.file]?.(call) ?? enoent(call.file))

describe('resolveToolchain from PATH', () => {
  beforeEach(() => {
    vi.stubEnv('LEAN_SYSROOT', '')
  })

  test('uses lean and lake from PATH when lean has the pinned version', async () => {
    const { calls } = byFile({ lean: () => ({ stdout: LEAN_BANNER }), lake: () => ({ stdout: 'Lake 5' }) })
    const found = await resolveToolchain(NEED)
    expect(found).toMatchObject({ lean: 'lean', lake: 'lake' })
    expect(calls.map((c) => c.file)).toStrictEqual(['lean', 'lake'])
  })

  test.each([
    ['another version', OLD_BANNER, /Lean on PATH is v4\.32\.2, but statechart requires v4\.34\.1\. Set LEAN_SYSROOT/],
    ['an unreadable version', 'garbled', /Lean on PATH is unknown/]
  ])('refuses a lean on PATH with %s', async (_name, banner, message) => {
    byFile({ lean: () => ({ stdout: banner }) })
    await expect(resolveToolchain(NEED)).rejects.toThrow(message)
  })

  test('reports that Lean cannot be found when PATH, mise, and the platform all fail', async () => {
    platformStub('linux', 'x64')
    byFile({})
    await expect(resolveToolchain(NEED)).rejects.toThrow(/Cannot find Lean v4\.34\.1\.\nInstall elan/)
  })

  test('does not try mise on a platform without a pinned release', async () => {
    platformStub('freebsd', 'x64')
    const { calls } = byFile({})
    await expect(resolveToolchain(NEED)).rejects.toThrow(/Cannot find Lean/)
    expect(calls.map((c) => c.file)).toStrictEqual(['lean'])
  })

  test('fails fast when lean on PATH errors with non-ENOENT (e.g. EACCES)', async () => {
    byFile({ lean: () => ({ startError: Object.assign(new Error('EACCES'), { code: 'EACCES' }) }) })
    await expect(resolveToolchain(NEED)).rejects.toThrow(/Lean on PATH failed `lean --version`: EACCES/)
  })

  test('fails fast when lake on PATH crashes instead of being missing', async () => {
    byFile({ lean: () => ({ stdout: LEAN_BANNER }), lake: () => ({ status: 2, stderr: 'segfault\n' }) })
    await expect(resolveToolchain(NEED)).rejects.toThrow(/Lake on PATH failed `lake --version`: segfault/)
  })

  test('aborts immediately when signal is already aborted', async () => {
    const { calls } = byFile({ lean: () => ({ stdout: LEAN_BANNER }) })
    await expect(resolveToolchain({ ...NEED, signal: AbortSignal.abort() })).rejects.toThrow(/aborted/)
    expect(calls).toStrictEqual([])
  })
})

describe('resolveToolchain elan shim fallback', () => {
  beforeEach(() => {
    vi.stubEnv('LEAN_SYSROOT', '')
  })

  test('falls back to verified pinned mise when lean on PATH is an elan shim exiting nonzero', async () => {
    const { exe } = platformStub('linux', 'x64')
    const root = tempDir()
    touchBins(path.join(root, 'bin'), exe)
    const { calls } = byFile({
      lean: () => ({ status: 1, stderr: 'error: no default toolchain configured\n' }),
      mise: () => ({ stdout: `${root}\n` }),
      [path.join(root, 'bin', `lean${exe}`)]: () => ({ stdout: LEAN_BANNER })
    })
    const found = await resolveToolchain(NEED)
    expect(found.lean).toBe(path.join(root, 'bin', `lean${exe}`))
    expect(calls.find((c) => c.file === 'mise')?.args).toStrictEqual(['where', miseSpec()])
  })

  test('falls back to verified pinned mise when lake on PATH exits nonzero', async () => {
    const { exe } = platformStub('linux', 'x64')
    const root = tempDir()
    touchBins(path.join(root, 'bin'), exe)
    const { calls } = byFile({
      lean: () => ({ stdout: LEAN_BANNER }),
      lake: () => ({ status: 1, stderr: 'error: toolchain does not provide lake\n' }),
      mise: () => ({ stdout: `${root}\n` }),
      [path.join(root, 'bin', `lean${exe}`)]: () => ({ stdout: LEAN_BANNER })
    })
    const found = await resolveToolchain(NEED)
    expect(found.lean).toBe(path.join(root, 'bin', `lean${exe}`))
    expect(calls.find((c) => c.file === 'mise')?.args).toStrictEqual(['where', miseSpec()])
  })

  test('reports the original PATH error when elan shim fails nonzero and mise fallback is unavailable', async () => {
    platformStub('linux', 'x64')
    byFile({ lean: () => ({ status: 1, stderr: 'error: no default toolchain configured\n' }) })
    await expect(resolveToolchain(NEED)).rejects.toThrow(
      /Lean on PATH failed `lean --version`: error: no default toolchain configured/
    )
  })

  test('propagates cancellation during mise fallback after nonzero PATH probe', async () => {
    platformStub('linux', 'x64')
    const controller = new AbortController()
    const { children } = byFile({
      lean: () => ({ status: 1, stderr: 'error: no default toolchain configured\n' }),
      mise: () => ({ hang: true })
    })
    const pending = resolveToolchain({ ...NEED, signal: controller.signal })
    await vi.waitFor(() => expect(children).toHaveLength(2))
    controller.abort()
    await expect(pending).rejects.toThrow(/aborted/)
  })
})

describe('resolveToolchain from mise', () => {
  beforeEach(() => {
    vi.stubEnv('LEAN_SYSROOT', '')
  })

  test('falls back to mise when lean on PATH has no lake', async () => {
    const { exe } = platformStub('linux', 'x64')
    const root = tempDir()
    touchBins(path.join(root, 'bin'), exe)
    const { calls } = byFile({
      lean: () => ({ stdout: LEAN_BANNER }),
      mise: () => ({ stdout: `${root}\n` }),
      [path.join(root, 'bin', `lean${exe}`)]: () => ({ stdout: LEAN_BANNER })
    })
    const found = await resolveToolchain(NEED)
    expect(found.lean).toBe(path.join(root, 'bin', `lean${exe}`))
    const mise = calls.find((c) => c.file === 'mise')
    expect(mise?.args).toStrictEqual(['where', miseSpec()])
  })

  test('installs the pinned toolchain with mise when it is not installed yet, then finds a nested bin folder', async () => {
    const { exe } = platformStub('linux', 'x64')
    const root = tempDir()
    touchBins(path.join(root, 'lean-4.34.1-linux', 'bin'), exe)
    let installed = false
    const { calls } = byFile({
      mise: ({ args }) => {
        if (args[0] === 'install') {
          installed = true
          return {}
        }
        return installed ? { stdout: root } : { status: 1 }
      },
      [path.join(root, 'lean-4.34.1-linux', 'bin', `lean${exe}`)]: () => ({ stdout: LEAN_BANNER })
    })
    const found = await resolveToolchain(NEED)
    expect(found.lean).toContain('lean-4.34.1-linux')
    expect(calls.filter((c) => c.file === 'mise').map((c) => c.args[0])).toStrictEqual(['where', 'install', 'where'])
  })

  test('reports mise install failure details when mise install fails', async () => {
    platformStub('linux', 'x64')
    byFile({
      mise: ({ args }) => (args[0] === 'install' ? { status: 1, stderr: 'checksum mismatch\n' } : { status: 1 })
    })
    await expect(resolveToolchain(NEED)).rejects.toThrow(/Cannot install Lean v4\.34\.1 via mise: checksum mismatch/)
  })

  test('reports that Lean cannot be found when mise cannot start', async () => {
    platformStub('linux', 'x64')
    byFile({ mise: () => ({ startError: new Error('no mise') }) })
    await expect(resolveToolchain(NEED)).rejects.toThrow(/Cannot find Lean/)
  })

  test('reports that Lean cannot be found when the mise install has no lean and lake', async () => {
    platformStub('linux', 'x64')
    const root = tempDir()
    byFile({ mise: () => ({ stdout: root }) })
    await expect(resolveToolchain(NEED)).rejects.toThrow(/Cannot find Lean/)
  })
})
