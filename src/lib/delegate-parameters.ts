import { type Static, Type } from 'typebox'

import { stringEnum } from './validation.ts'

const modes = ['single', 'swarm', 'arena', 'interrogate'] as const
export const MAX_DELEGATE_ITEMS = 8
export const thinkingLevels = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh'] as const
export type Thinking = (typeof thinkingLevels)[number]
export const parameters = Type.Object({
  mode: stringEnum(modes),
  tasks: Type.Array(Type.String({ minLength: 1 }), { minItems: 1, maxItems: MAX_DELEGATE_ITEMS }),
  role: Type.Optional(Type.String()),
  modelRole: Type.Optional(Type.String()),
  model: Type.Optional(
    Type.String({
      description:
        'Exact provider/model ID, or auto or inherit-parent, for single and swarm workers. Panels use their configured seats.'
    })
  ),
  models: Type.Optional(
    Type.Array(Type.String({ minLength: 1 }), {
      minItems: 1,
      maxItems: MAX_DELEGATE_ITEMS,
      description:
        'Exact provider/model IDs or aliases: one per seat for arena and interrogate, in place of the configured panel, or one per task for swarm, such as a model race.'
    })
  ),
  thinking: Type.Optional(stringEnum(thinkingLevels)),
  background: Type.Optional(
    Type.Boolean({
      description:
        "Return at once with each worker's id and sessionDir. Check completion with pstack_workers. Single and swarm only. Remote workers keep the target's timeout."
    })
  ),
  resume: Type.Optional(
    Type.String({
      description:
        "A prior local worker's sessionDir. Continues that worker's session in its checkout with the task as the next message. Mode single only."
    })
  ),
  readOnly: Type.Optional(Type.Boolean()),
  remote: Type.Optional(
    Type.String({
      maxLength: 32,
      description:
        'Operator-configured remote target for read-only single or swarm workers at a pinned origin commit. No shell and no fallback to local execution.'
    })
  ),
  mcpServers: Type.Optional(
    Type.Array(Type.String({ minLength: 1 }), {
      minItems: 1,
      maxItems: MAX_DELEGATE_ITEMS,
      uniqueItems: true,
      description:
        "Names of servers in this project's .pi/mcp.json to give write workers (readOnly false). Worker checkouts are untrusted, so the operator approves each exact entry first; refused without an interactive UI, for read-only workers and in Benny runs."
    })
  ),
  rubric: Type.Optional(Type.String()),
  base: Type.Optional(Type.String()),
  concurrency: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_DELEGATE_ITEMS })),
  runtime: Type.Optional(stringEnum(['rpc', 'sdk']))
})
export type DelegateParams = Static<typeof parameters>
