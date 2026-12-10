import {
  createFauxCore,
  fauxAssistantMessage,
  fauxText,
  fauxToolCall,
  getCurrentSystemPrompt,
  getCurrentTools,
  type SimpleStreamOptions,
  type TranscriptContext
} from '@earendil-works/pi-ai'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

// Test-only scripted model so the real Pi binary runs end to end without a paid provider.
// The last user turn is a script: each `CALL <tool> <json>` line becomes one tool call, issued in order as earlier
// calls return; with a `PARALLEL` line, every call goes out in one message. `SLEEP <ms>` waits (abortable), and
// `FINISH_NOW` answers `LOOP DONE`. Anything else is echoed with
// probes the tests assert on: declared tools, system prompt markers, reasoning level, model, and user turns.

const PROVIDER = 'pstack-faux'
const MAX_ECHO = 4_000
const MAX_RESPONSES = 10_000

type Messages = TranscriptContext['messages']

function textOf(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((part: unknown) =>
      typeof part === 'object' && part !== null && 'text' in part && typeof part.text === 'string' ? part.text : ''
    )
    .join('\n')
}

function lastUserIndex(messages: Messages): number {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === 'user') return i
  }
  return -1
}

function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer)
        resolve()
      },
      { once: true }
    )
  })
}

async function respond(
  context: TranscriptContext,
  options: SimpleStreamOptions | undefined,
  _state: unknown,
  model: { id: string }
) {
  const messages = context.messages
  const userAt = lastUserIndex(messages)
  const script = textOf(messages[userAt]?.content)
  const results = messages.slice(userAt + 1).filter((m) => m.role === 'toolResult')
  const calls = script
    .split('\n')
    .map((line) => line.match(/^CALL (\S+) (.+)$/))
    .filter((m): m is RegExpMatchArray => m !== null)
  if (/^PARALLEL$/m.test(script) && results.length === 0 && calls.length > 0) {
    const all = calls.map((m) => fauxToolCall(m[1] ?? '', JSON.parse(m[2] ?? '{}')))
    return fauxAssistantMessage(all, { stopReason: 'toolUse' })
  }
  const next = /^PARALLEL$/m.test(script) ? undefined : calls[results.length]
  if (next?.[1] && next[2]) {
    return fauxAssistantMessage(fauxToolCall(next[1], JSON.parse(next[2])), { stopReason: 'toolUse' })
  }
  const sleepMatch = script.match(/^SLEEP (\d+)$/m)
  if (sleepMatch?.[1] && results.length === 0) {
    // Lets a test find and watch the sleeping child process on any OS.
    const pidDir = process.env.FAUX_PID_DIR
    if (pidDir) writeFileSync(join(pidDir, String(process.pid)), '')
    await sleep(Number(sleepMatch[1]), options?.signal)
  }
  if (script.includes('FINISH_NOW')) return fauxAssistantMessage(fauxText('Finished.\nLOOP DONE'))
  if (results.length > 0) {
    const summary = results.map((r) => `TOOL_RESULT ${'toolName' in r ? r.toolName : '?'}: ${textOf(r.content)}`)
    return fauxAssistantMessage(fauxText(summary.join('\n').slice(0, MAX_ECHO)))
  }
  const system = getCurrentSystemPrompt(messages)
  const probes = [
    `ECHO ${script.slice(0, MAX_ECHO)}`,
    `TOOLS=${getCurrentTools(messages)
      .map((t) => t.name)
      .sort()
      .join(',')}`,
    `POTETO_AGENT=${system.includes('# Poteto subagent')}`,
    `COMMENT_SICKO=${system.includes('# Comment Sicko')}`,
    `MODELS_RULE=${system.includes('pstack Per-Role Model Configuration')}`,
    `POTETO_MODE=${system.includes('Active Mode: poteto-mode')}`,
    `REASONING=${options?.reasoning ?? 'none'}`,
    `MODEL=${model.id}`,
    `CWD=${process.cwd()}`,
    `ROOT=${system.match(/<pstack> package root: (.+)$/m)?.[1] ?? 'none'}`,
    `ADAPTER=${system.match(/Pi harness adapter: (.+)$/m)?.[1] ?? 'none'}`,
    `READ_ADAPTER=${system.includes('read the Pi harness adapter once per session')}`,
    `USER_TURNS=${messages.filter((m) => m.role === 'user').length}`
  ]
  return fauxAssistantMessage(fauxText(probes.join('\n')))
}

export default function fauxProvider(pi: ExtensionAPI): void {
  const core = createFauxCore({
    provider: PROVIDER,
    models: [
      { id: 'faux-reasoner', reasoning: true },
      { id: 'faux-plain', reasoning: false },
      { id: 'claude-opus-5-5', reasoning: true }
    ]
  })
  core.setResponses(Array.from({ length: MAX_RESPONSES }, () => respond))
  pi.registerProvider(PROVIDER, {
    baseUrl: 'http://faux.invalid',
    apiKey: 'faux',
    api: core.api,
    streamSimple: core.streamSimple,
    models: core.models.map((m) => ({
      id: m.id,
      name: m.id,
      reasoning: m.reasoning,
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128_000,
      maxTokens: 8_192
    }))
  })
}
