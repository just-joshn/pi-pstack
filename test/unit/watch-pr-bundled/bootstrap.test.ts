import { describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  bootstrapPaths,
  currentInstallKey,
  dependenciesCurrent,
  ensureDependenciesInstalled,
  installDependencies,
  restartWatcher,
  runCommand,
  type RunCommand,
  type RunOptions,
  type SpawnedProcess
} from '../../../src/skills/poteto-mode/scripts/bootstrap.ts'

const installFailureStatus = 2
const restartExitCode = 7
const expectedCallCount = 2
const installKeyPattern = /^[a-f0-9]{64}$/
const commandFailureStatus = 3

interface RecordedCall {
  readonly command: string
  readonly args: readonly string[]
  readonly options: RunOptions
}

function fakeRun(results: readonly SpawnedProcess[]): {
  readonly run: RunCommand
  readonly calls: RecordedCall[]
} {
  const calls: RecordedCall[] = []
  const run: RunCommand = (command, args, options) => {
    calls.push({ command, args, options })
    return results[calls.length - 1] ?? { status: 0, stdout: '', stderr: '' }
  }
  return { run, calls }
}

function workspace(): string {
  const directory = mkdtempSync(join(tmpdir(), 'poteto-bootstrap-'))
  writeFileSync(join(directory, 'package.json'), '{"name":"fixture"}')
  writeFileSync(join(directory, 'bun.lock'), 'lock')
  return directory
}

function installCommander(directory: string): void {
  mkdirSync(join(directory, 'node_modules', 'commander'), { recursive: true })
  writeFileSync(join(directory, 'node_modules', 'commander', 'package.json'), '{}')
}

describe('bootstrap paths and install key', () => {
  it('maps the bundled directories', () => {
    const directory = join(tmpdir(), 'tools')
    const paths = bootstrapPaths(directory)
    expect(paths.scriptsDirectory).toBe(directory)
    expect(paths.commanderPackagePath).toBe(join(directory, 'node_modules', 'commander', 'package.json'))
    expect(paths.installKeyPath).toBe(join(directory, 'node_modules', '.poteto-mode-tools-install-key'))
  })

  it('derives a stable key from the package manifest and lockfile', () => {
    const directory = workspace()
    try {
      const installKey = currentInstallKey(directory)
      expect(installKey).toMatch(installKeyPattern)
      expect(currentInstallKey(directory)).toBe(installKey)
      writeFileSync(join(directory, 'bun.lock'), 'changed lock')
      expect(currentInstallKey(directory)).not.toBe(installKey)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it('tracks commander presence and a matching install key', () => {
    const directory = workspace()
    try {
      const paths = bootstrapPaths(directory)
      const installKey = currentInstallKey(directory)
      expect(dependenciesCurrent(paths, installKey)).toBe(false)
      installCommander(directory)
      expect(dependenciesCurrent(paths, installKey)).toBe(false)
      writeFileSync(paths.installKeyPath, 'stale\n')
      expect(dependenciesCurrent(paths, installKey)).toBe(false)
      writeFileSync(paths.installKeyPath, `${installKey}\n`)
      expect(dependenciesCurrent(paths, installKey)).toBe(true)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})

describe('runCommand', () => {
  it('captures piped output and the exit status', () => {
    const directory = workspace()
    try {
      const piped = runCommand(process.execPath, ['-e', 'process.stdout.write("ok"); process.stderr.write("bad")'], {
        cwd: directory,
        stdio: 'pipe'
      })
      expect(piped.status).toBe(0)
      expect(piped.stdout).toBe('ok')
      expect(piped.stderr).toBe('bad')
      const failing = runCommand(process.execPath, ['-e', `process.exit(${commandFailureStatus})`], {
        cwd: directory,
        stdio: 'pipe'
      })
      expect(failing.status).toBe(commandFailureStatus)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it('inherits the caller streams when asked', () => {
    const directory = workspace()
    try {
      const inherited = runCommand(process.execPath, ['-e', ''], {
        cwd: directory,
        stdio: 'inherit',
        env: process.env
      })
      expect(inherited.status).toBe(0)
      expect(inherited.stdout).toBe('')
      expect(inherited.stderr).toBe('')
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})

describe('installDependencies', () => {
  it('forwards the lockfile install and its failure status', () => {
    const directory = workspace()
    try {
      const { run, calls } = fakeRun([{ status: installFailureStatus, stdout: '', stderr: '' }])
      expect(() => installDependencies(bootstrapPaths(directory), run)).toThrow(
        `bun install --frozen-lockfile exited with status ${installFailureStatus}`
      )
      expect(calls).toHaveLength(1)
      expect(calls[0]?.args).toEqual(['install', '--frozen-lockfile', '--ignore-scripts'])
      expect(calls[0]?.options).toEqual({ cwd: directory, stdio: 'pipe' })
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it('rejects a successful install that left commander missing', () => {
    const directory = workspace()
    try {
      const { run } = fakeRun([{ status: 0, stdout: '', stderr: '' }])
      expect(() => installDependencies(bootstrapPaths(directory), run)).toThrow(
        'bun install --frozen-lockfile completed without installing commander'
      )
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it('accepts a successful install that placed commander', () => {
    const directory = workspace()
    try {
      installCommander(directory)
      const { run } = fakeRun([{ status: 0, stdout: '', stderr: '' }])
      expect(() => installDependencies(bootstrapPaths(directory), run)).not.toThrow()
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})

describe('restartWatcher', () => {
  it('replays the watcher arguments with inherited streams', () => {
    const { run, calls } = fakeRun([{ status: restartExitCode, stdout: '', stderr: '' }])
    expect(restartWatcher(run)).toBe(restartExitCode)
    expect(calls[0]?.args).toEqual(process.argv.slice(1))
    expect(calls[0]?.options).toEqual({
      cwd: process.cwd(),
      env: process.env,
      stdio: 'inherit'
    })
  })

  it('falls back to exit 1 when the restart reports no status', () => {
    const { run } = fakeRun([{ status: null, stdout: '', stderr: '' }])
    expect(restartWatcher(run)).toBe(1)
  })
})

describe('ensureDependenciesInstalled', () => {
  it('keeps a current install without spawning anything', () => {
    const directory = workspace()
    try {
      const paths = bootstrapPaths(directory)
      installCommander(directory)
      writeFileSync(paths.installKeyPath, `${currentInstallKey(directory)}\n`)
      const { run, calls } = fakeRun([])
      expect(ensureDependenciesInstalled(directory, run)).toBeNull()
      expect(calls).toEqual([])
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it('installs, records the key, and returns the restart status', () => {
    const directory = workspace()
    try {
      const paths = bootstrapPaths(directory)
      installCommander(directory)
      const { run, calls } = fakeRun([
        { status: 0, stdout: '', stderr: '' },
        { status: restartExitCode, stdout: '', stderr: '' }
      ])
      expect(ensureDependenciesInstalled(directory, run)).toBe(restartExitCode)
      expect(calls).toHaveLength(expectedCallCount)
      expect(calls[0]?.options).toEqual({ cwd: directory, stdio: 'pipe' })
      expect(calls[1]?.options).toEqual({
        cwd: process.cwd(),
        env: process.env,
        stdio: 'inherit'
      })
      expect(readFileSync(paths.installKeyPath, 'utf8').trim()).toBe(currentInstallKey(directory))
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})
