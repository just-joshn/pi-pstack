import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { open, readFile, realpath } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import {
  createAgentSession,
  createReadToolDefinition,
  DefaultResourceLoader,
  getAgentDir,
  ModelRuntime,
  type SessionManager,
  SettingsManager,
  truncateHead,
  type ExtensionContext
} from '@earendil-works/pi-coding-agent'
import { type Selection, modelId } from './models.ts'
import { safeDisplay } from './workflow.ts'

export type Access = 'read' | 'worktree'
export type WorkerKind = 'poteto-agent' | 'general' | 'comment-sicko'
export interface WorkerLocation {
  cwd: string
  session: SessionManager
}
export interface WorktreeSource {
  commit: string
  prefix: string
}
export type Outcome =
  | { state: 'complete' | 'cancelled'; text: string }
  | { state: 'failed'; text: string; modelRejected?: true }

const root = new URL('../', import.meta.url)
const workerFile = new URL('skills/poteto-mode/worker.md', root)
const modeFile = new URL('skills/poteto-mode/SKILL.md', root)
const exec = promisify(execFile)
const maxReadableBytes = 2_000_000
const modelRejected = /\b(model_not_found|unknown model|model [^.\n]{1,120} (?:not found|does not exist))\b/i
const bundledSkills = fileURLToPath(new URL('skills/', root))
const bundledGuide = fileURLToPath(new URL('docs/harness/pi.md', root))
const maxProviderErrorChars = 2000
const gitTimeoutMs = 30_000
const noRepository = 'Writable delegation needs a Git repository with at least one commit.'

export function isWithin(directory: string, path: string): boolean {
  const child = relative(directory, path)
  return child !== '..' && !child.startsWith(`..${sep}`) && !isAbsolute(child)
}

function gitOptions(cwd: string, signal: AbortSignal) {
  const env = Object.fromEntries(
    ['PATH', 'HOME', 'USERPROFILE', 'SystemRoot', 'TMPDIR', 'TEMP', 'TMP'].map((name) => [name, process.env[name]])
  )
  return { cwd, signal, env, maxBuffer: 32_768, timeout: gitTimeoutMs }
}

// Runs before the approval dialog so a workspace that cannot host a worktree fails without asking.
export async function worktreeSource(cwd: string, base: string, signal: AbortSignal): Promise<WorktreeSource> {
  const opts = gitOptions(cwd, signal)
  let prefix: string
  let commit: string
  try {
    prefix = (await exec('git', ['rev-parse', '--show-prefix'], opts)).stdout.trim()
    commit = (await exec('git', ['rev-parse', '--verify', `${base}^{commit}`], opts)).stdout.trim()
  } catch (error) {
    signal.throwIfAborted()
    throw new Error(base === 'HEAD' ? noRepository : 'The base commit is not in this Git repository.', {
      cause: error
    })
  }
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)) throw new Error('Git did not return a commit ID for the worker.')
  return { commit, prefix }
}

// The worker starts in the same subdirectory the parent was opened in, so relative paths in a brief agree.
export async function workerWorktree(
  cwd: string,
  directory: string,
  { commit, prefix }: WorktreeSource,
  signal: AbortSignal
): Promise<string> {
  const path = join(directory, 'checkout')
  await exec(
    'git',
    ['-c', `core.hooksPath=${join(directory, 'no-hooks')}`, 'worktree', 'add', '--detach', '--', path, commit],
    gitOptions(cwd, signal)
  )
  const checkout = await realpath(path)
  const start = await realpath(join(checkout, prefix)).catch(() => undefined)
  if (start && isWithin(checkout, start)) return start
  await exec('git', ['worktree', 'remove', '--force', '--', path], gitOptions(cwd, AbortSignal.timeout(gitTimeoutMs)))
  throw new Error(
    `The worker cannot start in ${prefix} because the base commit lacks it or links it outside the checkout.`
  )
}

async function openWorkerFile(directory: string, candidate: string) {
  const path = await realpath(candidate)
  const parts = relative(directory, path).split(sep)
  const sensitive = parts.some(
    (part) =>
      part === '.git' ||
      part === '.pi' ||
      part === '.ssh' ||
      part === '.npmrc' ||
      part.startsWith('.env') ||
      /\.(?:key|pem|p12|pfx)$/i.test(part)
  )
  if (!isWithin(directory, path) || sensitive)
    throw new Error('Read path is outside the delegate scope or is sensitive.')
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const info = await file.stat()
    if (!info.isFile() || info.size > maxReadableBytes)
      throw new Error('Read-only delegates read regular files of up to 2 MB.')
    return file
  } catch (error) {
    await file.close()
    throw error
  }
}

async function scopedRead(cwd: string) {
  const [skills, guide] = await Promise.all([realpath(bundledSkills), realpath(bundledGuide)])
  const scopedPath = async (candidate: string) => {
    const path = await realpath(candidate)
    if (path === guide) return openWorkerFile(dirname(guide), path)
    return openWorkerFile(isWithin(skills, path) ? skills : cwd, path)
  }
  return createReadToolDefinition(cwd, {
    operations: {
      async access(path) {
        const file = await scopedPath(path)
        await file.close()
      },
      async readFile(path) {
        const file = await scopedPath(path)
        try {
          const buffer = Buffer.alloc(maxReadableBytes + 1)
          const { bytesRead } = await file.read(buffer)
          if (bytesRead > maxReadableBytes) throw new Error('Read-only delegate file exceeded 2 MB.')
          return buffer.subarray(0, bytesRead)
        } finally {
          await file.close()
        }
      }
    }
  })
}

async function instructionText(kind: WorkerKind, signal: AbortSignal): Promise<string> {
  const files = [workerFile]
  if (kind !== 'general') files.push(new URL(`agents/${kind}.md`, root))
  if (kind === 'poteto-agent') files.push(modeFile)
  const documents = await Promise.all(files.map((file) => readFile(file, { encoding: 'utf8', signal })))
  return documents.join('\n\n')
}

async function workerResources(cwd: string, access: Access, instructions: string) {
  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } })
  const read = access === 'read' ? await scopedRead(cwd) : undefined
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir: getAgentDir(),
    settingsManager,
    noExtensions: true,
    noContextFiles: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    appendSystemPrompt: [instructions],
    extensionFactories: read ? [(pi) => pi.registerTool(read)] : []
  })
  await resourceLoader.reload()
  return { resourceLoader, settingsManager }
}

async function connectModel(
  ctx: ExtensionContext,
  selection: Selection,
  signal: AbortSignal
): Promise<{ runtime: ModelRuntime; apiKey?: string }> {
  const agentDir = getAgentDir()
  const runtime = await ModelRuntime.create({
    authPath: join(agentDir, 'auth.json'),
    modelsPath: join(agentDir, 'models.json'),
    signal
  })
  const model = selection.model
  if (
    !runtime.getModel(model.provider, model.id) ||
    ctx.modelRegistry.getRegisteredProviderIds().includes(model.provider)
  ) {
    const provider = ctx.modelRegistry.getProvider(model.provider)
    if (provider) runtime.registerNativeProvider(provider)
  }
  if (!runtime.getModel(model.provider, model.id)) {
    throw new Error(`Worker cannot use ${modelId(model)} in a separate Pi session.`)
  }
  // The parent can hold a key that exists only in memory, such as Pi's --api-key. OAuth stays with auth.json.
  if (ctx.modelRegistry.isUsingOAuth(model)) return { runtime }
  const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model)
  if (!auth.ok || !auth.apiKey) return { runtime }
  await runtime.setRuntimeApiKey(model.provider, auth.apiKey, { signal })
  return { runtime, apiKey: auth.apiKey }
}

export async function runWorker(
  ctx: ExtensionContext,
  selection: Selection,
  access: Access,
  location: WorkerLocation,
  kind: WorkerKind,
  brief: string,
  signal: AbortSignal
): Promise<Outcome> {
  const { cwd, session: sessionManager } = location
  const instructions = await instructionText(kind, signal)
  const [{ resourceLoader, settingsManager }, { runtime: modelRuntime, apiKey }] = await Promise.all([
    workerResources(cwd, access, instructions),
    connectModel(ctx, selection, signal)
  ])
  signal.throwIfAborted()
  const { session } = await createAgentSession({
    cwd,
    modelRuntime,
    resourceLoader,
    settingsManager,
    sessionManager,
    model: selection.model,
    thinkingLevel: selection.effort,
    tools: access === 'read' ? ['read'] : ['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls']
  })
  try {
    await session.bindExtensions({})
    const outcome = await promptWorker(session, kind, brief, signal)
    return apiKey ? { ...outcome, text: outcome.text.replaceAll(apiKey, '[redacted]') } : outcome
  } finally {
    session.dispose()
  }
}

async function promptWorker(
  session: Awaited<ReturnType<typeof createAgentSession>>['session'],
  kind: WorkerKind,
  brief: string,
  signal: AbortSignal
): Promise<Outcome> {
  const abort = () => {
    void session.abort()
  }
  signal.addEventListener('abort', abort, { once: true })
  try {
    signal.throwIfAborted()
    const modePath = kind === 'poteto-agent' ? `\nMode file: ${fileURLToPath(modeFile)}\n` : ''
    await session.prompt(`Read ${fileURLToPath(workerFile)} before anything else.\n\n${brief}${modePath}`)
    signal.throwIfAborted()
    const last = session.messages.at(-1)
    if (last?.role === 'assistant' && last.stopReason === 'error' && modelRejected.test(last.errorMessage ?? '')) {
      return {
        state: 'failed',
        modelRejected: true,
        text: 'The provider rejected this worker model. A fresh delegate will pick an available fallback.'
      }
    }
    if (last?.role === 'assistant' && last.stopReason === 'error') {
      const reason = safeDisplay(last.errorMessage ?? 'no error message').slice(0, maxProviderErrorChars)
      return { state: 'failed', text: `Worker stopped on a provider error: ${reason}` }
    }
    if (last?.role !== 'assistant' || last.stopReason === 'aborted') {
      return {
        state: 'failed',
        text: 'Worker did not finish a response. Check its Pi session.'
      }
    }
    const result = safeDisplay(session.getLastAssistantText() ?? '')
    const bounded = truncateHead(result, { maxBytes: 12_000, maxLines: 250 })
    return {
      state: 'complete',
      text: bounded.content + (bounded.truncated ? '\n[Truncated. See the worker session for the full output.]' : '')
    }
  } finally {
    signal.removeEventListener('abort', abort)
  }
}
