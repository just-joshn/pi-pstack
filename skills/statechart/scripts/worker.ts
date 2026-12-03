import { Buffer } from 'node:buffer'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { inspect } from 'node:util'
import { checkView } from './frontends/view.ts'
import { checkLeanView } from './lean/frontends/view.ts'
import { compileLean } from './lean/pipeline.ts'
import { extractFacts, packageRelativeFile, relocatableFactsFile } from './lean/run.ts'
import { compile } from './pipeline.ts'
import { check, messageOf } from './run.ts'

const EXIT_ERROR = 2

const writeDraft = (stage: string, files: ReadonlyMap<string, Iterable<string | Uint8Array>>) => {
  const draft = path.join(stage, 'draft')
  fs.mkdirSync(draft)
  for (const [name, parts] of files) {
    const fd = fs.openSync(path.join(draft, name), 'wx')
    try {
      for (const part of parts) fs.writeSync(fd, typeof part === 'string' ? Buffer.from(part) : part)
      fs.writeSync(fd, '\n')
    } finally {
      fs.closeSync(fd)
    }
  }
  fs.renameSync(draft, path.join(stage, 'done'))
}

const loadView = async (viewFile: string | undefined): Promise<{ readonly [name: string]: unknown }> =>
  // The caller selects the executable view module at runtime.
  viewFile ? await import(pathToFileURL(path.resolve(viewFile)).href) : {}

const runTla = async (stage: string, [specFile, configFile, viewFile]: readonly (string | undefined)[]) => {
  if (specFile === undefined || configFile === undefined) throw new Error('Expected staging, spec, and config paths.')
  const view = checkView(await loadView(viewFile), inspect)
  const result = await check(specFile, configFile)
  try {
    const { files, exit } = compile(result, view)
    writeDraft(stage, files)
    return exit
  } finally {
    result.close?.()
  }
}

const runLean = async (stage: string, [leanFile, theorem, tactics, viewFile]: readonly (string | undefined)[]) => {
  if (leanFile === undefined || theorem === undefined || tactics === undefined)
    throw new Error('Expected staging, Lean file, theorem, and tactics arguments.')
  const view = checkLeanView(await loadView(viewFile), inspect)
  const isReplay = Boolean(process.env.STATECHART_LEAN_REPLAY)
  const outDir = process.env.STATECHART_LEAN_OUT_DIR
  const facts = await extractFacts({ file: leanFile, theorem })
  const factsFile = outDir ? relocatableFactsFile(outDir, leanFile) : undefined
  const reportFile = !isReplay ? packageRelativeFile(leanFile) : undefined
  const { files, exit } = compileLean(facts, { view, tactics: tactics === '1', factsFile, reportFile })
  writeDraft(stage, new Map([...files].map(([name, content]) => [name, [content]])))
  return exit
}

/** Run one staged check and write its output into `stage/done`. Argument one picks `tla` or `lean`. */
export const workerMain = async (argv: readonly string[]) => {
  try {
    const [mode, stage, ...rest] = argv
    if (mode !== 'tla' && mode !== 'lean') throw new Error(`Unknown worker mode ${mode ?? '(none)'}.`)
    if (stage === undefined)
      throw new Error(
        mode === 'tla' ? 'Expected staging, spec, and config paths.' : 'Expected staging, Lean file, and theorem.'
      )
    return mode === 'tla' ? await runTla(stage, rest) : await runLean(stage, rest)
  } catch (error) {
    process.stderr.write(`${messageOf(error)}\n`)
    return EXIT_ERROR
  }
}

if (import.meta.main) process.exit(await workerMain(process.argv.slice(2)))
