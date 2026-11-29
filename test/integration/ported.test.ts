import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'

import { expect, test } from 'vitest'

import { srcDir } from '../../src/lib/catalog.ts'

const minimumPortedFiles = 100

function markdown(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : markdown(path)
    return entry.name.endsWith('.md') ? [path] : []
  })
}

const ported = ['skills', 'agents', 'docs', 'automations'].flatMap((dir) => markdown(join(srcDir, dir)))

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
      expect(text, `${relative(srcDir, path)} still says ${pattern}`).not.toMatch(pattern)
  }
})
