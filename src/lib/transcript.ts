import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

import { isRecord } from './validation.ts'

const sessionEntries = (raw: string) =>
  raw
    .split('\n')
    .filter(Boolean)
    .map((line): unknown => JSON.parse(line))

const messagesOf = (entries: unknown[]) =>
  entries.flatMap((entry) =>
    isRecord(entry) && entry['type'] === 'message' && isRecord(entry['message']) ? [entry['message']] : []
  )

const sessionMessages = (raw: string) => messagesOf(sessionEntries(raw))

function resolveReadPath(path: string, cwd: string) {
  const bare = path.startsWith('@') ? path.slice(1) : path
  const expanded = bare === '~' ? homedir() : bare.startsWith('~/') ? join(homedir(), bare.slice(2)) : bare
  return resolve(cwd, expanded)
}
const escapePattern = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

function modelPatterns(model: string) {
  const parts = [model, ...(model.includes('/') ? [model.slice(model.indexOf('/') + 1)] : [])].filter(Boolean)
  return [...new Set(parts)].map((part) => new RegExp(escapePattern(part), 'gi'))
}

export function blindTranscript(raw: string, model: string) {
  const patterns = modelPatterns(model)
  return sessionMessages(raw)
    .map((m) =>
      patterns.reduce(
        (text, pattern) => text.replace(pattern, '[redacted-model]'),
        JSON.stringify({
          role: m['role'],
          content: m['content'],
          toolName: m['toolName'],
          toolCallId: m['toolCallId'],
          isError: m['isError']
        })
      )
    )
    .join('\n')
}
export function readPaths(raw: string) {
  const entries = sessionEntries(raw)
  const header = entries.find((entry) => isRecord(entry) && entry['type'] === 'session')
  const cwd = isRecord(header) && typeof header['cwd'] === 'string' ? header['cwd'] : undefined
  const messages = messagesOf(entries)
  const succeeded = new Set(
    messages
      .filter((m) => m['role'] === 'toolResult' && m['isError'] !== true && m['toolCallId'])
      .map((m) => m['toolCallId'])
  )
  const readPath = (call: unknown) =>
    isRecord(call) &&
    call['type'] === 'toolCall' &&
    call['name'] === 'read' &&
    isRecord(call['arguments']) &&
    typeof call['arguments']['path'] === 'string' &&
    succeeded.has(call['id'])
      ? [cwd ? resolveReadPath(call['arguments']['path'], cwd) : call['arguments']['path']]
      : []
  return messages.flatMap((m) => (Array.isArray(m['content']) ? m['content'].flatMap(readPath) : []))
}
