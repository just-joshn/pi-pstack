import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const root = join(import.meta.dirname, '..', '..', '..')
const scriptsDirectory = join(root, 'skills', 'poteto-mode', 'scripts')

interface Manifest {
  readonly dependencies: Record<string, string>
  readonly devDependencies: Record<string, string>
  readonly scripts: Record<string, string>
  readonly files: string[]
}

interface LockEntry {
  readonly dependencies?: Record<string, string>
  readonly dev?: boolean
}

interface Lockfile {
  readonly packages: Record<string, LockEntry> & { readonly '': LockEntry }
}

function readManifest(path: string): Manifest {
  const manifest: Manifest = JSON.parse(readFileSync(path, 'utf8'))
  return manifest
}

function readLockfile(path: string): Lockfile {
  const lockfile: Lockfile = JSON.parse(readFileSync(path, 'utf8'))
  return lockfile
}

function packedPath(path: string, files: readonly string[]): boolean {
  return files.some((entry) => (entry.endsWith('/') ? path.startsWith(entry) : path === entry))
}

describe('packed watch-pr dependencies', () => {
  it('installs the exact commander version with the package', () => {
    const manifest = readManifest(join(root, 'package.json'))
    const standalone = readManifest(join(scriptsDirectory, 'package.json'))
    expect(manifest.dependencies.commander).toBe(standalone.dependencies.commander)
    expect(manifest.devDependencies).not.toHaveProperty('commander')
    expect(manifest.scripts).not.toHaveProperty('postinstall')
    expect(manifest.scripts).not.toHaveProperty('preinstall')
    expect(manifest.scripts).not.toHaveProperty('install')
  })

  it('keeps commander as a production package in the lockfile', () => {
    const lock = readLockfile(join(root, 'package-lock.json')).packages
    expect(lock[''].dependencies).toEqual({ commander: '15.1.0' })
    expect(lock['node_modules/commander']).not.toHaveProperty('dev')
  })
})

describe('watch-pr launcher', () => {
  const launcher = readFileSync(join(scriptsDirectory, 'watch-pr', 'watch-pr'), 'utf8')

  it('refuses Bun auto-install when commander is missing', () => {
    expect(launcher.split('\n')[0]).toBe('#!/usr/bin/env -S bun --no-install')
  })

  it('starts the CLI without a first-use install or package write', () => {
    expect(existsSync(join(scriptsDirectory, 'bootstrap.ts'))).toBe(false)
    expect(launcher.split('\n').slice(1).join('\n')).not.toMatch(/bootstrap|spawn|install|writeFile|exec/i)
    expect(launcher).toContain("import { main } from './cli.ts'")
  })
})

describe('packed README links', () => {
  it('link only to files in the package or to public URLs', () => {
    const { files } = readManifest(join(root, 'package.json'))
    const readme = readFileSync(join(root, 'README.md'), 'utf8')
    const targets = [...readme.matchAll(/\]\(([^)\s]+)\)/g)].flatMap((match) => {
      const target = (match[1] ?? '').split('#')[0] ?? ''
      return target === '' || /^[a-z][a-z0-9+.-]*:/i.test(target) ? [] : [target.replace(/^\.\//, '')]
    })
    expect(targets.length).toBeGreaterThan(0)
    expect(targets.filter((target) => !packedPath(target, files) || !existsSync(join(root, target)))).toEqual([])
  })
})
