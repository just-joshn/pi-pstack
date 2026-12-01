import { isRecord } from './validation.ts'

function sessionMessages(raw: string) {
  return raw
    .split('\n')
    .filter(Boolean)
    .map((line): unknown => JSON.parse(line))
    .flatMap((entry) =>
      isRecord(entry) && entry['type'] === 'message' && isRecord(entry['message']) ? [entry['message']] : []
    )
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
  const messages = sessionMessages(raw)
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
      ? [call['arguments']['path']]
      : []
  return messages.flatMap((m) => (Array.isArray(m['content']) ? m['content'].flatMap(readPath) : []))
}
