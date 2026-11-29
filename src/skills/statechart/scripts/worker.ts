import { Buffer } from 'node:buffer'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { inspect } from 'node:util'
import { checkView } from './frontends/view.ts'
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

// The caller selects the executable view module at runtime.
const loadView = async (viewFile: string | undefined) =>
  checkView(viewFile ? await import(pathToFileURL(path.resolve(viewFile)).href) : {}, inspect)

/** Run one staged check and write its output into `stage/done`. */
export const workerMain = async (argv: readonly string[]) => {
  try {
    const [stage, specFile, configFile, viewFile] = argv
    if (stage === undefined || specFile === undefined || configFile === undefined)
      throw new Error('Expected staging, spec, and config paths.')
    const view = await loadView(viewFile)
    const { files, exit } = compile(await check(specFile, configFile), view)
    writeDraft(stage, files)
    return exit
  } catch (error) {
    process.stderr.write(`${messageOf(error)}\n`)
    return EXIT_ERROR
  }
}

if (import.meta.main) process.exit(await workerMain(process.argv.slice(2)))
