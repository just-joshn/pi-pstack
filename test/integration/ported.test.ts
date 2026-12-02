import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'

import { expect, test } from 'vitest'

import { packageRoot, srcDir } from '../../src/lib/resources.ts'

const minimumPortedFiles = 100

function markdown(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : markdown(path)
    return entry.name.endsWith('.md') ? [path] : []
  })
}

const ported = ['skills', 'agents', 'docs/guide', 'automations'].flatMap((dir) => markdown(join(packageRoot, dir)))

const cursorOnly = [
  /\.cursor\b/,
  /\.mdc\b/,
  /\bTask\b(?! list)/,
  /subagent_type/,
  /run_in_background/,
  /generalPurpose/,
  /cursor-team-kit/,
  /AskQuestion/,
  /-(?:xhigh|high|medium|low)-fast\b/,
  /\bCursor\b/
]

test('the ported files name Pi mechanisms, not Cursor ones', () => {
  expect(ported.length > minimumPortedFiles).toBeTruthy()
  for (const path of ported) {
    const text = readFileSync(path, 'utf8')
    for (const pattern of cursorOnly)
      expect(text, `${relative(packageRoot, path)} still says ${pattern}`).not.toMatch(pattern)
  }
})

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : sourceFiles(path)
    return /\.(?:ts|mjs|js)$/.test(entry.name) ? [path] : []
  })
}

const retiredCommands = [
  /\/pstack-status\b/,
  /\/pstack-map\b/,
  /\/pstack-run\b/,
  /\/pstack-goal\b/,
  /\/pstack-clear\b/,
  /\/pstack-loop\b/,
  /\bpstack_catalog\b/
]

test('shipped runtime code does not reference retired commands or catalog tools', () => {
  const files = [...sourceFiles(join(packageRoot, 'extensions')), ...sourceFiles(srcDir)]
  expect(files.length).toBeGreaterThan(0)
  for (const path of files) {
    const text = readFileSync(path, 'utf8')
    for (const pattern of retiredCommands)
      expect(text, `${relative(packageRoot, path)} still references retired ${pattern}`).not.toMatch(pattern)
  }
})
