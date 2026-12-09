import { type ChildProcess, spawn } from 'node:child_process'
import type { ThinkingOption } from './models.ts'

export interface ChildRunOptions {
  readonly prompt: string
  readonly cwd: string
  readonly sessionFile: string
  readonly readonly: boolean
  readonly model?: string
  readonly thinking?: ThinkingOption
  readonly systemPrompt?: string
  readonly timeoutMs: number
  readonly signal?: AbortSignal
  readonly onProgress?: (text: string) => void
}

export interface ChildRunResult {
  readonly exitCode: number | null
  readonly output: string
  readonly stderr: string
  readonly aborted: boolean
  readonly timedOut: boolean
}

const READONLY_TOOLS = 'read,grep,find,ls'
const MAX_BUFFER_CHARS = 200_000
const KILL_GRACE_MS = 3_000

export function buildChildArgs(options: ChildRunOptions): string[] {
  const args = ['--mode', 'json', '--no-extensions', '--session', options.sessionFile]
  if (options.readonly) {
    args.push('--tools', READONLY_TOOLS)
  }
  if (options.model) {
    args.push('--model', options.model)
  }
  if (options.thinking) {
    args.push('--thinking', options.thinking)
  }
  if (options.systemPrompt) {
    args.push('--append-system-prompt', options.systemPrompt)
  }
  args.push('-p', options.prompt)
  return args
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

export function extractAssistantTextFromEvent(line: string): string | undefined {
  const trimmed = line.trim()
  if (!trimmed.startsWith('{')) return undefined
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (!isRecord(parsed) || parsed.type !== 'message_end') return undefined
    const message = parsed.message
    if (!isRecord(message) || message.role !== 'assistant' || !Array.isArray(message.content)) {
      return undefined
    }
    const texts: string[] = []
    for (const part of message.content) {
      if (isRecord(part) && part.type === 'text' && typeof part.text === 'string') {
        texts.push(part.text)
      }
    }
    return texts.length > 0 ? texts.join('\n') : undefined
  } catch {
    return undefined
  }
}

function terminateChild(child: ChildProcess): void {
  if (child.killed || child.exitCode !== null) return
  child.kill('SIGTERM')
  const timer = setTimeout(() => {
    if (child.exitCode === null) child.kill('SIGKILL')
  }, KILL_GRACE_MS)
  timer.unref()
}

export function boundTail(text: string): string {
  return text.length > MAX_BUFFER_CHARS ? text.slice(-MAX_BUFFER_CHARS) : text
}

function attachAbort(signal: AbortSignal | undefined, onAbort: () => void): () => void {
  if (!signal) return () => undefined
  if (signal.aborted) {
    onAbort()
    return () => undefined
  }
  signal.addEventListener('abort', onAbort, { once: true })
  return () => signal.removeEventListener('abort', onAbort)
}

const NODE_SCRIPT_EXT = /\.(?:mjs|cjs|js)$/i

function resolveSpawnCommand(piBin: string, args: readonly string[]): { command: string; spawnArgs: string[] } {
  if (NODE_SCRIPT_EXT.test(piBin)) {
    return { command: process.execPath, spawnArgs: [piBin, ...args] }
  }
  return { command: piBin, spawnArgs: [...args] }
}

export function runPiChildProcess(options: ChildRunOptions): Promise<ChildRunResult> {
  const piBin = process.env.PI_PSTACK_PI_BIN?.trim() || 'pi'
  const { command, spawnArgs } = resolveSpawnCommand(piBin, buildChildArgs(options))
  const child = spawn(command, spawnArgs, {
    cwd: options.cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: false
  })

  return new Promise<ChildRunResult>((resolve, reject) => {
    let stdoutBuf = ''
    let stderrBuf = ''
    let lastAssistantText = ''
    let aborted = false
    let timedOut = false

    const detachAbort = attachAbort(options.signal, () => {
      aborted = true
      terminateChild(child)
    })

    const timeout = setTimeout(() => {
      timedOut = true
      terminateChild(child)
    }, options.timeoutMs)

    child.stdout.on('data', (chunk: Buffer) => {
      stdoutBuf += chunk.toString('utf8')
      const lines = stdoutBuf.split('\n')
      stdoutBuf = boundTail(lines.pop() ?? '')
      for (const line of lines) {
        const text = extractAssistantTextFromEvent(line)
        if (text) {
          lastAssistantText = text.slice(0, MAX_BUFFER_CHARS)
          options.onProgress?.(lastAssistantText)
        }
      }
    })

    child.stderr.on('data', (chunk: Buffer) => {
      if (stderrBuf.length < MAX_BUFFER_CHARS) {
        stderrBuf += chunk.toString('utf8').slice(0, MAX_BUFFER_CHARS - stderrBuf.length)
      }
    })

    child.on('error', (err) => {
      clearTimeout(timeout)
      detachAbort()
      reject(err)
    })

    child.on('close', (exitCode) => {
      clearTimeout(timeout)
      detachAbort()
      const trailing = extractAssistantTextFromEvent(stdoutBuf)
      if (trailing) lastAssistantText = trailing.slice(0, MAX_BUFFER_CHARS)
      const output = lastAssistantText || stdoutBuf.trim().slice(0, MAX_BUFFER_CHARS)
      resolve({ exitCode, output, stderr: stderrBuf.trim(), aborted, timedOut })
    })
  })
}
