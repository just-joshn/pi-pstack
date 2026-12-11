import { readdir } from 'node:fs/promises'

// Each module is named after its atlas row and exports one scenario or a list of branch scenarios for that row.
// Loading only the requested rows keeps one unfinished module from blocking the others.
export async function loadScenarios(rows) {
  const names = (await readdir(new URL('.', import.meta.url)))
    .filter((name) => name.endsWith('.mjs') && name !== 'index.mjs')
    .map((name) => name.slice(0, -'.mjs'.length))
    .filter((name) => rows.length === 0 || rows.some((row) => row.split('/')[0] === name))
    .sort()
  const modules = await Promise.all(names.map((name) => import(`./${name}.mjs`)))
  return modules.flatMap((module) => module.default)
}
