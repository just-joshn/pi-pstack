import { existsSync, realpathSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { getAgentDir } from '@earendil-works/pi-coding-agent'

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

export function getPackageRoot(): string {
  return PACKAGE_ROOT
}

export function getPiAgentDir(): string {
  const override = process.env.PI_CODING_AGENT_DIR?.trim()
  return override && override.length > 0 ? resolve(override) : getAgentDir()
}

export function getModelsRulePath(): string {
  return join(getPiAgentDir(), 'rules', 'pstack-models.md')
}

export function getAdapterDocPath(): string {
  return join(PACKAGE_ROOT, 'docs', 'harness', 'pi.md')
}

export function getPotetoSkillPath(): string {
  return join(PACKAGE_ROOT, 'skills', 'poteto-mode', 'SKILL.md')
}

export function getAgentsDir(): string {
  return join(PACKAGE_ROOT, 'agents')
}

export function resolveSafeAttachmentPath(cwd: string, inputPath: string): string {
  if (inputPath.includes('\0')) {
    throw new Error(`Invalid attachment path: ${inputPath}`)
  }
  const base = existsSync(cwd) ? realpathSync(cwd) : resolve(cwd)
  const resolved = resolve(base, inputPath)
  const effective = existsSync(resolved) ? realpathSync(resolved) : resolved
  const rel = relative(base, effective)
  if (rel.startsWith('..') || rel.includes(`..${process.platform === 'win32' ? '\\' : '/'}`)) {
    throw new Error(`Attachment path escapes workspace: ${inputPath}`)
  }
  return effective
}
