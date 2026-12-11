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
export type Outcome =
  | { state: 'complete' | 'cancelled'; text: string }
  | { state: 'failed'; text: string; modelRejected?: true }

const root = new URL('../', import.meta.url)
const workerFile = new URL('skills/poteto-mode/worker.md', root)
const modeFile = new URL('skills/poteto-mode/SKILL.md', root)
const exec = promisify(execFile)
const maxReadableBytes = 2_000_000
const maxWorkerTurns = 32
const modelRejected = /\b(model_not_found|unknown model|model [^.\n]{1,120} (?:not found|does not exist))\b/i
const bundledSkills = fileURLToPath(new URL('skills/', root))
const bundledGuide = fileURLToPath(new URL('docs/harness/pi.md', root))

export function isWithin(directory: string, path: string): boolean {
  const child = relative(directory, path)
  return child !== '..' && !child.startsWith(`..${sep}`) && !isAbsolute(child)
}

export async function workerWorktree(
  cwd: string,
  directory: string,
  base: string,
  signal: AbortSignal
): Promise<string> {
  const path = join(directory, 'checkout')
  const env = Object.fromEntries(
    ['PATH', 'HOME', 'USERPROFILE', 'SystemRoot', 'TMPDIR', 'TEMP', 'TMP'].map((name) => [name, process.env[name]])
  )
  const opts = { cwd, signal, env, maxBuffer: 32_768, timeout: 30_000 }
  const { stdout } = await exec('git', ['rev-parse', '--verify', `${base}^{commit}`], opts)
  const commit = stdout.trim()
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)) throw new Error('Git did not return a commit ID for the worker.')
  await exec(
    'git',
    ['-c', `core.hooksPath=${join(directory, 'no-hooks')}`, 'worktree', 'add', '--detach', '--', path, commit],
    opts
  )
  return realpath(path)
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

async function connectModel(ctx: ExtensionContext, selection: Selection, signal: AbortSignal): Promise<ModelRuntime> {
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
  return runtime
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
  const [{ resourceLoader, settingsManager }, modelRuntime] = await Promise.all([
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
    return await promptWorker(session, kind, brief, signal)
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
  let turns = 0
  const stopCounting = session.subscribe((event) => {
    if (event.type === 'turn_end' && ++turns >= maxWorkerTurns) abort()
  })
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
    if (last?.role !== 'assistant' || last.stopReason === 'error' || last.stopReason === 'aborted') {
      return {
        state: 'failed',
        text:
          turns >= maxWorkerTurns
            ? 'Worker reached its 32-turn limit.'
            : 'Worker did not finish a response. Check its Pi session.'
      }
    }
    const result = safeDisplay(session.getLastAssistantText() ?? '')
    const bounded = truncateHead(result, { maxBytes: 12_000, maxLines: 250 })
    return {
      state: 'complete',
      text: bounded.content + (bounded.truncated ? '\n[Truncated. See the worker session for the full output.]' : '')
    }
  } finally {
    stopCounting()
    signal.removeEventListener('abort', abort)
  }
}
