import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const srcDir = fileURLToPath(new URL('../', import.meta.url))
export const packageRoot = fileURLToPath(new URL('../../', import.meta.url))
export const packageFile = (path: string) => readFile(join(packageRoot, path), 'utf8')

const potetoDir = join(packageRoot, 'skills/poteto-mode')
export const potetoFileContext = (location: string) =>
  `File: ${location}\nA path starting with ../ resolves from ${dirname(location)}; other relative paths resolve from ${potetoDir}.`
