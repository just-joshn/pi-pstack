import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const scriptsDirectory = fileURLToPath(new URL('.', import.meta.url))
const installArguments = ['install', '--frozen-lockfile', '--ignore-scripts'] as const

export interface BootstrapPaths {
  readonly scriptsDirectory: string
  readonly commanderPackagePath: string
  readonly installKeyPath: string
}

export interface SpawnedProcess {
  readonly status: number | null
  readonly stdout: string
  readonly stderr: string
}

export interface RunOptions {
  readonly cwd: string
  readonly stdio: 'inherit' | 'pipe'
  readonly env?: NodeJS.ProcessEnv
}

export type RunCommand = (command: string, args: readonly string[], options: RunOptions) => SpawnedProcess

export const runCommand: RunCommand = (command, args, options) => {
  const result = spawnSync(command, [...args], {
    cwd: options.cwd,
    ...(options.env === undefined ? {} : { env: options.env }),
    stdio: options.stdio === 'inherit' ? 'inherit' : ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8'
  })
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
}

export function bootstrapPaths(directory: string): BootstrapPaths {
  const nodeModulesDirectory = join(directory, 'node_modules')
  return {
    scriptsDirectory: directory,
    commanderPackagePath: join(nodeModulesDirectory, 'commander', 'package.json'),
    installKeyPath: join(nodeModulesDirectory, '.poteto-mode-tools-install-key')
  }
}

export function currentInstallKey(directory: string): string {
  return createHash('sha256')
    .update(readFileSync(join(directory, 'package.json')))
    .update('\0')
    .update(readFileSync(join(directory, 'bun.lock')))
    .digest('hex')
}

export function dependenciesCurrent(paths: BootstrapPaths, installKey: string): boolean {
  return (
    existsSync(paths.commanderPackagePath) &&
    existsSync(paths.installKeyPath) &&
    readFileSync(paths.installKeyPath, 'utf8').trim() === installKey
  )
}

export function installDependencies(paths: BootstrapPaths, run: RunCommand = runCommand): void {
  const result = run(process.execPath, installArguments, { cwd: paths.scriptsDirectory, stdio: 'pipe' })
  if (result.status !== 0) {
    process.stdout.write(result.stdout)
    process.stderr.write(result.stderr)
    throw new Error(`bun install --frozen-lockfile exited with status ${result.status}`)
  }
  if (!existsSync(paths.commanderPackagePath)) {
    throw new Error('bun install --frozen-lockfile completed without installing commander')
  }
}

export function restartWatcher(run: RunCommand = runCommand): number {
  const restarted = run(process.execPath, process.argv.slice(1), {
    cwd: process.cwd(),
    env: process.env,
    stdio: 'inherit'
  })
  return restarted.status ?? 1
}

/**
 * Installs the bundled dependencies when the lockfile-derived key changed, then
 * asks the caller to restart the watcher. Returns the restarted exit status, or
 * null when the current install is already good.
 */
export function ensureDependenciesInstalled(
  directory: string = scriptsDirectory,
  run: RunCommand = runCommand
): number | null {
  const paths = bootstrapPaths(directory)
  const installKey = currentInstallKey(paths.scriptsDirectory)
  if (dependenciesCurrent(paths, installKey)) return null
  installDependencies(paths, run)
  writeFileSync(paths.installKeyPath, `${installKey}\n`)
  return restartWatcher(run)
}
