import { resolve } from 'node:path'
import { DefaultResourceLoader, SettingsManager } from '@earendil-works/pi-coding-agent'

// This script is copied into an install without the repository, so it keeps its guards inline.
const packageName = process.argv[2]
if (!packageName) throw new Error('Expected the installed package name')

const cwd = process.cwd()
const loader = new DefaultResourceLoader({
  cwd,
  agentDir: resolve(cwd, '.pi-agent'),
  settingsManager: SettingsManager.inMemory(),
  additionalExtensionPaths: [resolve(cwd, 'node_modules', packageName)],
  noExtensions: true,
  noSkills: true,
  noPromptTemplates: true,
  noThemes: true,
  noContextFiles: true
})

await loader.reload()
const result = loader.getExtensions()
if (result.errors.length !== 0) throw new Error('Packed extension must load without errors')
if (result.extensions.length !== 1) throw new Error('Expected exactly one packed extension entry')
process.stdout.write('Packed extension loaded through Pi.\n')
