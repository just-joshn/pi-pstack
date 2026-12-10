import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { getAgentDir } from '@earendil-works/pi-coding-agent'

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

export function getPackageRoot(): string {
  return PACKAGE_ROOT
}

/** `getAgentDir()` already honors `--agent-dir` and `PI_CODING_AGENT_DIR`. */
export function getModelsRulePath(): string {
  return join(getAgentDir(), 'rules', 'pstack-models.md')
}

/** Kept worktrees hold a worker's uncommitted edits, so they live under the agent dir, not the OS temp dir. */
export function getWorktreesDir(): string {
  return join(getAgentDir(), 'pstack', 'worktrees')
}

export function getAdapterDocPath(): string {
  return join(PACKAGE_ROOT, 'docs', 'harness', 'pi.md')
}

export function getPotetoSkillPath(): string {
  return join(PACKAGE_ROOT, 'skills', 'poteto-mode', 'SKILL.md')
}

export function getWorkerPath(): string {
  return join(PACKAGE_ROOT, 'skills', 'poteto-mode', 'worker.md')
}

export function getReadonlyGatePath(): string {
  return join(PACKAGE_ROOT, 'extensions', 'pstack-readonly-gate.ts')
}

export function getAgentsDir(): string {
  return join(PACKAGE_ROOT, 'agents')
}

/**
 * Attachments are listed in the child's brief, as the Claude Code adapter does; the child reads them with its
 * own tools. pstack briefs point at files outside the workspace (worker.md, skill files), so only existence is
 * checked, to fail fast with a useful error instead of handing the child a dead path.
 */
export function resolveAttachmentPath(cwd: string, inputPath: string): string {
  if (inputPath.trim() === '' || /[\0\r\n]/.test(inputPath)) throw new Error(`Invalid attachment path: ${inputPath}`)
  // Pi's own path tools accept `@path`; docs/extensions.md#custom-tools asks custom tools to do the same.
  const absolute = resolve(cwd, inputPath.replace(/^@/, ''))
  if (!existsSync(absolute)) throw new Error(`Attachment not found: ${absolute}`)
  return absolute
}
