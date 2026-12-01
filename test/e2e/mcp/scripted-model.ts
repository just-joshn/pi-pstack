// An offline Pi model provider for tests. It calls the tool named by a "FAKE_CALL <tool> <json arguments>" line
// in the prompt, then answers with "RESULT" and the tool's output. It contacts no service.
import { type AssistantMessage, createAssistantMessageEventStream, type Usage } from '@earendil-works/pi-ai'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'

const free = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
const usage: Usage = { ...free, totalTokens: 0, cost: { ...free, total: 0 } }
const call = /FAKE_CALL (\S+) (\{.*\})/

function textOf(content: unknown) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((block: unknown) => (typeof block === 'object' && block && 'text' in block ? block.text : ''))
    .join('')
}

export default function (pi: ExtensionAPI) {
  // pstack finds the extension that provides a worker's model through the commands that extensions register.
  pi.registerCommand('scripted-model', {
    description: 'Marks the offline scripted model as loaded',
    handler: async () => undefined
  })
  pi.registerProvider('scripted', {
    baseUrl: 'http://127.0.0.1:1',
    apiKey: 'unused',
    api: 'scripted-api',
    models: [
      {
        id: 'echo',
        name: 'echo',
        reasoning: false,
        input: ['text'],
        cost: free,
        contextWindow: 100_000,
        maxTokens: 4096
      }
    ],
    streamSimple(model, context) {
      const stream = createAssistantMessageEventStream()
      const last = context.messages.at(-1)
      const prompt = context.messages
        .map((message) => (message.role === 'user' ? textOf(message.content) : ''))
        .join('\n')
      const request = call.exec(prompt)
      const base = {
        role: 'assistant',
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage,
        timestamp: Date.now()
      } as const
      queueMicrotask(() => {
        let message: AssistantMessage
        if (last?.role !== 'toolResult' && request?.[1] && request[2]) {
          const toolCall = {
            type: 'toolCall',
            id: 'call-1',
            name: request[1],
            arguments: JSON.parse(request[2])
          } as const
          message = { ...base, content: [toolCall], stopReason: 'toolUse' }
          stream.push({ type: 'start', partial: { ...message, content: [] } })
          stream.push({ type: 'toolcall_end', contentIndex: 0, toolCall, partial: message })
          stream.push({ type: 'done', reason: 'toolUse', message })
        } else {
          const text = last?.role === 'toolResult' ? `RESULT ${textOf(last.content)}` : 'NO_CALL'
          message = { ...base, content: [{ type: 'text', text }], stopReason: 'stop' }
          stream.push({ type: 'start', partial: { ...message, content: [] } })
          stream.push({ type: 'done', reason: 'stop', message })
        }
        stream.end()
      })
      return stream
    }
  })
}
