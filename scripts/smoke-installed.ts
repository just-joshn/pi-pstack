import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { delimiter, dirname, resolve } from 'node:path'
import {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager
} from '@earendil-works/pi-coding-agent'

const [packageName, proofFixture] = process.argv.slice(2)
if (!packageName || !proofFixture) throw new Error('Expected the installed package name and Lean proof fixture')

const cwd = process.cwd()
const agentDir = resolve(cwd, '.pi-agent')
const packageDir = resolve(cwd, 'node_modules', packageName)
const settingsManager = SettingsManager.inMemory({ packages: [packageDir] })
const loader = new DefaultResourceLoader({
  cwd,
  agentDir,
  settingsManager,
  noPromptTemplates: true,
  noThemes: true,
  noContextFiles: true
})

await loader.reload()
const result = loader.getExtensions()
if (result.errors.length !== 0) throw new Error('Packed extension must load without errors')
if (result.extensions.length !== 1) throw new Error('Expected exactly one packed extension entry')
const commands = [...(result.extensions[0]?.commands.keys() ?? [])].sort().join(',')
if (commands !== 'loop,poteto-mode,pstack-automation,pstack-pause,setup-pstack')
  throw new Error(`Unexpected packed extension commands: ${commands}`)
const skills = new Set(loader.getSkills().skills.map(({ name }) => name))
for (const name of ['arena', 'swarm', 'interrogate', 'deslop', 'control-cli', 'control-ui']) {
  if (!skills.has(name)) throw new Error(`Pi did not discover the packed skill ${name}`)
}
const sessionManager = SessionManager.inMemory(cwd)
const { session } = await createAgentSession({ cwd, agentDir, settingsManager, sessionManager, resourceLoader: loader })
try {
  for (const [flag, enabled] of [
    ['--on', true],
    ['--off', false],
    ['on', true],
    ['off', false]
  ] as const) {
    await session.prompt(`/poteto-mode ${flag}`)
    const latest = sessionManager.getBranch().at(-1)
    const data: unknown = latest?.type === 'custom' && latest.customType === 'pstack.mode' ? latest.data : undefined
    if (typeof data !== 'object' || data === null || !('enabled' in data) || data.enabled !== enabled)
      throw new Error(`The packed /poteto-mode ${flag} command did not save enabled=${enabled} on the active branch`)
  }
  const tools = session.getActiveToolNames()
  for (const tool of ['pstack_plan', 'pstack_delegate', 'pstack_watch_pr']) {
    if (!tools.includes(tool)) throw new Error(`Packed extension did not register ${tool}`)
  }
  if (tools.includes('pstack_catalog')) throw new Error('Packed extension still registers the catalog tool')
} finally {
  session.dispose()
}
process.stdout.write('Packed extension loaded through Pi and persisted current and legacy mode toggles.\n')

const scripts = resolve(packageDir, 'skills/statechart/scripts')
const nativeWindows = process.platform === 'win32'
const program = nativeWindows ? process.execPath : resolve(scripts, 'statechart')
const flags = nativeWindows
  ? [
      '--disable-warning=ExperimentalWarning',
      '--require',
      resolve(scripts, 'node-loader.mjs'),
      resolve(scripts, 'statechart.ts')
    ]
  : []
const out = resolve(cwd, 'proof')
execFileSync(program, [...flags, resolve(proofFixture, 'Clean.lean'), 'Clean.main', '--out', out], {
  timeout: 15_000,
  env: {
    ...process.env,
    ...Object.fromEntries([
      ['PATH', [dirname(process.execPath), process.env.PATH].filter(Boolean).join(delimiter)],
      ['STATECHART_LEAN_REPLAY', proofFixture]
    ])
  }
})
if (readFileSync(resolve(out, 'lemmas.mmd'), 'utf8') !== readFileSync(resolve(proofFixture, 'lemmas.mmd'), 'utf8'))
  throw new Error('The installed Statechart launcher did not reproduce the recorded proof chart')
process.stdout.write('Packed Statechart reproduced a recorded Lean proof chart.\n')
