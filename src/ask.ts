import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import { boundedText, OUTPUT_LIMIT_NOTE } from './output.ts'

interface AskOption {
  readonly id: string
  readonly label: string
}

interface AskQuestionItem {
  readonly id: string
  readonly prompt: string
  readonly options: readonly AskOption[]
  readonly allowMultiple?: boolean
}

const OTHER_OPTION = 'Other (type custom answer)'
const DONE_OPTION = 'Done selecting'
const MAX_QUESTIONS = 10

const AskOptionSchema = Type.Object({
  id: Type.String({ description: 'Option identifier' }),
  label: Type.String({ description: 'Option text shown to the user' })
})

const AskQuestionSchema = Type.Object({
  id: Type.String({ description: 'Question identifier' }),
  prompt: Type.String({ description: 'Question text shown to the user' }),
  options: Type.Array(AskOptionSchema, { description: 'Choices presented to the user' }),
  allowMultiple: Type.Optional(Type.Boolean({ description: 'Allow selecting multiple options' }))
})

const AskParams = Type.Object({
  questions: Type.Array(AskQuestionSchema, { description: 'One or more questions to ask the user' })
})

async function askSingle(ctx: ExtensionContext, item: AskQuestionItem, signal?: AbortSignal): Promise<string[]> {
  const opts = signal ? { signal } : undefined
  const labels = [...item.options.map((opt) => opt.label), OTHER_OPTION]
  const picked = await ctx.ui.select(item.prompt, labels, opts)
  if (!picked || signal?.aborted) return []
  if (picked === OTHER_OPTION) {
    const custom = await ctx.ui.input(item.prompt, 'Type your answer...', opts)
    return custom ? [custom] : []
  }
  const matched = item.options.find((opt) => opt.label === picked)
  return [matched ? matched.id : picked]
}

async function askMultiple(ctx: ExtensionContext, item: AskQuestionItem, signal?: AbortSignal): Promise<string[]> {
  const opts = signal ? { signal } : undefined
  const selected = new Set<string>()
  const maxIterations = item.options.length + MAX_QUESTIONS
  for (let i = 0; i < maxIterations; i += 1) {
    if (signal?.aborted) break
    const labels = [
      DONE_OPTION,
      ...item.options.map((opt) => `${selected.has(opt.id) ? '[x]' : '[ ]'} ${opt.label}`),
      OTHER_OPTION
    ]
    const picked = await ctx.ui.select(`${item.prompt} (${selected.size} selected)`, labels, opts)
    if (!picked || picked === DONE_OPTION) break
    if (picked === OTHER_OPTION) {
      const custom = await ctx.ui.input(item.prompt, 'Type custom value...', opts)
      if (custom) selected.add(custom)
      continue
    }
    const clean = picked.replace(/^\[[ x]\] /, '')
    const matched = item.options.find((opt) => opt.label === clean)
    if (!matched) continue
    if (selected.has(matched.id)) {
      selected.delete(matched.id)
    } else {
      selected.add(matched.id)
    }
  }
  return [...selected]
}

export function registerAskTool(pi: ExtensionAPI): void {
  pi.registerTool({
    name: 'pstack_ask',
    label: 'pstack Ask',
    description: `Ask the user structured single-select or multi-select questions (Cursor AskQuestion equivalent). ${OUTPUT_LIMIT_NOTE}`,
    parameters: AskParams,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      if (params.questions.length === 0 || params.questions.length > MAX_QUESTIONS) {
        throw new Error(`questions must contain between 1 and ${MAX_QUESTIONS} items.`)
      }
      if (!ctx.hasUI) {
        const text = 'No interactive UI available in this mode. Ask the user in plain text.'
        return { content: [{ type: 'text', text }], details: { nonInteractive: true, answers: {} } }
      }
      const answers: Record<string, string[]> = {}
      for (const item of params.questions) {
        if (signal?.aborted) break
        answers[item.id] = item.allowMultiple
          ? await askMultiple(ctx, item, signal)
          : await askSingle(ctx, item, signal)
      }
      const lines = Object.entries(answers).map(
        ([id, vals]) => `${id}: ${vals.length > 0 ? vals.join(', ') : '(none)'}`
      )
      return {
        content: [{ type: 'text', text: boundedText(lines.join('\n')) }],
        details: { nonInteractive: false, answers }
      }
    }
  })
}
