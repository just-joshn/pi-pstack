import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { describe, expect, test } from 'vitest'

const scripts = fileURLToPath(new URL('../../../src/skills/statechart/scripts/', import.meta.url))

/** The pinned toolchain release is data, so the one non-TypeScript file pure modules may reach. */
const ALLOWED_DATA = ['lean/lean-pin.json']

const posix = (file: string) => file.split(path.sep).join('/')

const sources = (target: string): string[] => {
  const full = path.join(scripts, target)
  if (!fs.statSync(full).isDirectory()) return [target]
  return fs
    .readdirSync(full, { recursive: true, encoding: 'utf8' })
    .map((entry) => posix(path.join(target, entry)))
    .filter((file) => fs.statSync(path.join(scripts, file)).isFile())
}

// Load each target in a child process and record every module edge Node resolves.
const RECORD = `
import { registerHooks } from "node:module";
const edges = [];
registerHooks({
  resolve(specifier, context, nextResolve) {
    const resolved = nextResolve(specifier, context);
    if (context.parentURL !== import.meta.url) edges.push([context.parentURL, resolved.url]);
    return resolved;
  },
});
for (const url of process.argv.slice(1)) await import(url);
console.log(JSON.stringify(edges));
`

const loads = (...targets: string[]): string[][] => {
  const urls = targets.flatMap(sources).map((file) => pathToFileURL(path.join(scripts, file)).href)
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', RECORD, ...urls], { encoding: 'utf8' })
  const name = (url: string) => (url.startsWith('file:') ? posix(path.relative(scripts, fileURLToPath(url))) : url)
  const edges: unknown = JSON.parse(out)
  if (!Array.isArray(edges)) throw new Error('expected a list of edges')
  return edges.map((edge: unknown) => {
    if (!Array.isArray(edge)) throw new Error('expected an edge')
    return edge.map((url: unknown) => name(String(url)))
  })
}

const COMMENT =
  /("(?:[^"\\\n]|\\[\s\S])*"|'(?:[^'\\\n]|\\[\s\S])*'|`(?:[^`\\]|\\[\s\S])*`)|\/\/[^\n]*|\/\*[\s\S]*?\*\//g
const codeOf = (file: string) =>
  fs.readFileSync(path.join(scripts, file), 'utf8').replace(COMMENT, (_match, text: string | undefined) => text ?? ' ')

const RUNTIME =
  /\b(?:process|require|globalThis|global|Deno|Bun|Buffer|setImmediate|clearImmediate|fetch)\b|\bimport\s*\(/g
const TYPE_IMPORT =
  /\b(?:import|export)\s+type\b\s*(?:[\w$]+|\*(?:\s*as\s+[\w$]+)?|\{[^}]*\})\s*from\s*["']([^"']*)["']/g

const typeImports = (file: string) =>
  Array.from(codeOf(file).matchAll(TYPE_IMPORT), (m) => posix(path.join(path.dirname(file), m[1] ?? '')))

const IR = 'lean/ir.ts'
const PURE = ['lean/ir.ts', 'lean/toolchain.ts', 'lean/passes', 'lean/pipeline.ts', 'lean/frontends', 'lean/backends']

describe('lean module boundaries', () => {
  test('lean/ir.ts imports nothing', () => {
    expect(loads(IR)).toStrictEqual([])
    expect(typeImports(IR)).toStrictEqual([])
  })

  test('each lean pass imports only lean/ir.ts', () => {
    const files = sources('lean/passes')
    expect(files.filter((file) => !file.endsWith('.ts'))).toStrictEqual([])
    const found = loads('lean/passes')
    expect(found.length).toBeGreaterThan(0)
    expect(found.filter(([, to]) => to !== IR)).toStrictEqual([])
    expect(files.flatMap(typeImports).filter((to) => to !== IR)).toStrictEqual([])
  })

  test('lean/pipeline.ts reaches no node: module and imports only lean/ir.ts types', () => {
    expect(loads('lean/pipeline.ts').filter(([, to]) => to?.startsWith('node:'))).toStrictEqual([])
    expect(typeImports('lean/pipeline.ts').filter((to) => to !== IR)).toStrictEqual([])
  })

  test('pure lean modules reach only TypeScript and the pin, and name no runtime global or import()', () => {
    const reached = loads(...PURE).flatMap(([, to]) => (to === undefined || to.startsWith('node:') ? [] : [to]))
    const files = [...new Set([...PURE.flatMap(sources), ...reached])]
    expect(files.filter((file) => !file.endsWith('.ts') && !ALLOWED_DATA.includes(file))).toStrictEqual([])
    const named = files.filter((file) => file.endsWith('.ts') && codeOf(file).match(RUNTIME) !== null)
    expect(named).toStrictEqual([])
  })

  test('no lean frontend or backend loads a node: module', () => {
    for (const folder of ['lean/frontends', 'lean/backends']) {
      expect(sources(folder).length, folder).toBeGreaterThan(0)
      expect(
        loads(folder).filter(([, to]) => to?.startsWith('node:')),
        folder
      ).toStrictEqual([])
    }
  })
})
