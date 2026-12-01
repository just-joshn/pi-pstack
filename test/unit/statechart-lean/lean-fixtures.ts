import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseFacts } from '../../../src/skills/statechart/scripts/lean/frontends/facts.ts'
import type { Facts, LeanCompileOptions } from '../../../src/skills/statechart/scripts/lean/ir.ts'
import { compileLean } from '../../../src/skills/statechart/scripts/lean/pipeline.ts'

/**
 * Lean runs recorded once against Lean v4.34.1. Each folder holds the facts as extracted and the files the
 * command wrote. `statechart-lean` is the small corpus the CLI tests replay. `statechart-lean-extra` holds one
 * folder per scenario of the live suite, with files produced by the upstream pipeline as the oracle.
 */
export const CORPUS = fileURLToPath(new URL('../../../tests/fixtures/statechart-lean/', import.meta.url))
export const EXTRA = fileURLToPath(new URL('../../../tests/fixtures/statechart-lean-extra/', import.meta.url))

const folders = (root: string) =>
  fs
    .readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()

export const corpusNames = folders(CORPUS)
export const extraNames = folders(EXTRA)

export const corpusDir = (name: string) => path.join(CORPUS, name)

export const readFixture = (name: string, file: string, root = CORPUS) =>
  fs.readFileSync(path.join(root, name, file), 'utf8')

export const hasFixture = (name: string, file: string, root = CORPUS) => fs.existsSync(path.join(root, name, file))

export const loadFacts = (name: string, root = CORPUS): Facts => parseFacts(readFixture(name, 'facts.json', root))

export const compileFixture = (name: string, options?: LeanCompileOptions, root = CORPUS) =>
  compileLean(loadFacts(name, root), options)

/** The compiled text of one output file, which must exist. */
export const outputText = (files: ReadonlyMap<string, string>, name: string) => {
  const text = files.get(name)
  if (text === undefined) throw new Error(`expected ${name} in ${[...files.keys()].join(', ')}`)
  return text
}
