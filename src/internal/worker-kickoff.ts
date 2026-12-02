import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

import type { AuthorizedRemote } from './remote-transport.ts'
import type { Thinking } from '../lib/delegate-parameters.ts'
import { isBennyRun } from '../lib/jobs.ts'
import { mcpExtensions, mcpGrantArgs, mcpTools } from '../lib/mcp-access.ts'
import { packageRoot, potetoFileContext } from '../lib/resources.ts'
import { workerBaseIsolation, workerIsolation } from '../models.ts'
import type { ParentDiff } from './parent-diff.ts'

const READ_ONLY_TOOLS = ['read', 'grep', 'find', 'ls'] as const
const OMITTED_PATHS_SHOWN = 50

export const workerReadOnlyTools = (shell?: boolean) => (shell ? [...READ_ONLY_TOOLS, 'bash'] : [...READ_ONLY_TOOLS])

export const workerMcpEnabled = (readOnly: boolean) => !readOnly && !isBennyRun()

export function workerArgs(options: {
  model: string
  thinking: Thinking
  readOnly: boolean
  shell?: boolean | undefined
  extension?: string | undefined
  mcpGrant?: string | undefined
  sessionDir: string
  sessionId: string
  prompt: string
}) {
  const benny = isBennyRun()
  const mcp = workerMcpEnabled(options.readOnly)
  return [
    '--mode',
    'json',
    ...(mcp
      ? [
          ...workerBaseIsolation,
          ...mcpExtensions.flatMap((extension) => ['-e', extension]),
          ...(options.mcpGrant ? mcpGrantArgs(options.mcpGrant) : [])
        ]
      : workerIsolation),
    ...(options.extension && !benny ? ['-e', options.extension] : []),
    '--tools',
    options.readOnly
      ? workerReadOnlyTools(options.shell).join(',')
      : [...READ_ONLY_TOOLS, 'bash', 'edit', 'write', ...(mcp ? mcpTools : [])].join(','),
    '--session-dir',
    options.sessionDir,
    '--session-id',
    options.sessionId,
    '--model',
    options.model,
    '--thinking',
    options.thinking,
    '--',
    options.prompt
  ]
}

function diffNotes(diff: ParentDiff | undefined) {
  if (!diff) return ['Parent diff artifact unavailable; uncommitted parent changes are not described anywhere.']
  const more = diff.omitted.length > OMITTED_PATHS_SHOWN ? ` and ${diff.omitted.length - OMITTED_PATHS_SHOWN} more` : ''
  return [
    `Parent diff artifact (changes since ${diff.base}, including commits, tracked changes and untracked files): ${diff.path}. Write worktrees start at the selected committed base and do not include uncommitted changes.`,
    diff.uncommittedPath &&
      `Uncommitted changes against HEAD (apply with git apply inside a worktree at HEAD when scope includes working-tree edits): ${diff.uncommittedPath}.`,
    diff.omitted.length &&
      `Untracked files omitted from the artifact (too large, too many or unreadable): ${diff.omitted.slice(0, OMITTED_PATHS_SHOWN).join(', ')}${more}.`
  ]
}

export async function workerPrompt(
  request: { role: string; task: string; contract?: string | undefined },
  options: { remote?: AuthorizedRemote | undefined; workerRubric?: string | undefined; diff?: ParentDiff | undefined }
) {
  const kickoffPath = join(packageRoot, 'skills', 'poteto-mode', 'worker.md')
  const routerPath = join(packageRoot, 'skills', 'poteto-mode', 'SKILL.md')
  const [kickoff, contract, router] = await Promise.all([
    readFile(kickoffPath, 'utf8'),
    request.contract ? readFile(join(packageRoot, 'agents', request.contract), 'utf8') : Promise.resolve(undefined),
    request.role === 'poteto-agent' ? readFile(routerPath, 'utf8') : Promise.resolve(undefined)
  ])
  return [
    options.remote
      ? 'Read the worker.md text below before anything else.'
      : `Read ${kickoffPath} before anything else.`,
    kickoff,
    contract ? contract.replace(/^---\n[\s\S]*?\n---\n/, '') : 'Independent scoped worker.',
    router !== undefined && [!options.remote && potetoFileContext(routerPath), router].filter(Boolean).join('\n\n'),
    options.remote &&
      `Remote worker: your checkout is ${options.remote.target.repo} at ${options.remote.sha}, read-only. Parent filesystem paths are not accessible here.`,
    `Assigned task: ${request.task}`,
    options.workerRubric && `Finish predicate / rubric: ${options.workerRubric}`,
    ...diffNotes(options.diff)
  ]
    .filter(Boolean)
    .join('\n')
}
