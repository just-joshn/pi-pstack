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

// Each row module, with its scenarios and the branches it accounts for without a replay.
export async function loadModules() {
  const names = (await readdir(new URL('.', import.meta.url)))
    .filter((name) => name.endsWith('.mjs') && name !== 'index.mjs')
    .map((name) => name.slice(0, -'.mjs'.length))
  const modules = await Promise.all(names.map(async (name) => [name, await import(`./${name}.mjs`)]))
  return new Map(modules.map(([name, module]) => [name, { scenarios: [module.default ?? []].flat(), accounted: module.accounted ?? [], sourceLevel: module.sourceLevel ?? [] }]))
}
