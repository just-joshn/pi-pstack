import { type ExtensionAPI, truncateHead } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import { safeDisplay, textResult } from './workflow.ts'

const defaultEntries = 15
const maxExcerpt = 600

export function registerSessionTools(pi: ExtensionAPI): void {
  pi.registerTool({
    name: 'pstack_session',
    label: 'Pstack session trail',
    description:
      'Locate this Pi session and inspect recent entries on its active branch for pickup or verification. Never opens another project.',
    parameters: Type.Object(
      { limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })) },
      { additionalProperties: false }
    ),
    async execute(_id, { limit }, signal, _update, ctx) {
      signal?.throwIfAborted()
      const session = ctx.sessionManager
      const trail = session
        .getBranch()
        .slice(-(limit ?? defaultEntries))
        .map((entry) => {
          if (entry.type !== 'message') return `${entry.id} ${entry.type}`
          const { message } = entry
          if (message.role !== 'user' && message.role !== 'assistant') return `${entry.id} ${message.role}`
          const text =
            typeof message.content === 'string'
              ? message.content
              : message.content
                  .filter((item) => item.type === 'text')
                  .map(({ text }) => text)
                  .join(' ')
          return `${entry.id} ${message.role} ${safeDisplay(text.slice(0, maxExcerpt))}`
        })
      const file = session.getSessionFile()
      const output = `${file ?? '(in-memory session)'}\nWorkspace: ${ctx.cwd}\nActive branch:\n${trail.join('\n')}`
      const bounded = truncateHead(output, { maxBytes: 16_000, maxLines: 500 })
      return textResult(bounded.content + (bounded.truncated ? '\n[Truncated. Request fewer entries.]' : ''))
    }
  })
}
