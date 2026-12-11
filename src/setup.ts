import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import {
  availableModels,
  budgets,
  defaultSettings,
  efforts,
  judgeRole,
  maxModelSettingsBytes,
  migrateChoices,
  modelDefaultsVersion,
  type ModelSettings,
  modelId,
  parseSettings,
  readModels,
  roles,
  saveModels,
  suggestedChoices,
  validateChoices
} from './models.ts'
import { Type } from 'typebox'
import { report, textResult } from './workflow.ts'

const timeout = { timeout: 120_000 }
const budgetOptions = ['large — xhigh reasoning', 'medium — high reasoning', 'small — medium reasoning']
const maxModelNames = 80
const maxSetupAttempts = 8

async function offerVerification(pi: ExtensionAPI, ctx: ExtensionContext): Promise<void> {
  const projectSkills = pi.getCommands().filter((cmd) => cmd.source === 'skill' && cmd.sourceInfo.scope === 'project')
  const live = projectSkills.some((cmd) => /^skill:verify-/.test(cmd.name) && !cmd.name.includes('formal'))
  const formal = projectSkills.some((cmd) => /^skill:(?:formal-|verify.*formal|prove-)/.test(cmd.name))
  const requested: string[] = []
  if (
    !live &&
    (await ctx.ui.confirm('Live verification', 'Generate a project-local skill to drive the real app?', timeout))
  ) {
    requested.push('create-verification-skill')
  }
  if (
    !formal &&
    (await ctx.ui.confirm(
      'Formal verification',
      'Generate a project-local skill to prove a property in your code?',
      timeout
    ))
  ) {
    requested.push('create-formal-verification-skill')
  }
  if (requested.length) {
    pi.sendUserMessage(
      requested.length === 1
        ? `/skill:${requested[0]}`
        : `I accepted both setup offers. Load and follow ${requested.map((name) => `/skill:${name}`).join(' and ')} in that order.`,
      { expandPromptTemplates: true }
    )
  }
}

async function draftSettings(pi: ExtensionAPI, ctx: ExtensionContext): Promise<ModelSettings | undefined> {
  const current = await readModels().catch((error: unknown) => {
    const reason = error instanceof Error ? error.message : String(error)
    ctx.ui.notify(`${reason} Setup starts from the defaults. Saving writes role-settings.json.`, 'warning')
    return defaultSettings()
  })
  const catalog = availableModels(ctx)
  const choice = await ctx.ui.select(`Pstack reasoning budget (current: ${current.budget})`, budgetOptions, timeout)
  const budget = budgets[budgetOptions.indexOf(choice ?? '')]
  if (!budget) return undefined
  const migrated = migrateChoices(current, catalog)
  const draft = {
    defaults: modelDefaultsVersion,
    budget,
    roles: suggestedChoices({ ...current, roles: migrated.roles }, catalog, budget)
  }
  if (migrated.notes.length) report(pi, ctx, `Setup replaced old default values. ${migrated.notes.join(' ')}`)
  const modelList = catalog.slice(0, maxModelNames).map(modelId).join(', ') || 'none detected'
  report(pi, ctx, `Available models: ${modelList}. Aliases: inherit-parent, auto. Efforts: ${efforts.join(', ')}.`)
  if (!draft.roles[judgeRole]?.length) {
    report(
      pi,
      ctx,
      `${judgeRole}: no detected model can judge, and inherit-parent or auto never judges. Add models from another vendor, or save it empty and judge delegation will report that it cannot run.`
    )
  }
  return draft
}

async function setup(pi: ExtensionAPI, ctx: ExtensionContext): Promise<void> {
  if (!ctx.hasUI) {
    report(
      pi,
      ctx,
      'Setup needs an interactive Pi session with model and approval dialogs. No model settings were written.'
    )
    return
  }
  if (!ctx.isIdle()) throw new Error('Run setup after the current turn settles.')
  const draft = await draftSettings(pi, ctx)
  if (!draft) return
  let text = JSON.stringify(draft, null, 2)
  for (let attempt = 0; attempt < maxSetupAttempts; attempt++) {
    const input = await ctx.ui.editor('Review pstack roles. Edit the JSON or accept it unchanged.', text)
    if (input === undefined) return
    text = input
    try {
      if (input.length > maxModelSettingsBytes) throw new Error('Pstack configuration exceeds 32 KB.')
      const chosen = parseSettings(JSON.parse(input))
      if (roles.some((role) => !chosen.roles[role])) throw new Error('Confirm a choice for every role.')
      const unavailable = validateChoices(chosen.roles, availableModels(ctx))
      if (unavailable) throw new Error(unavailable)
      if (
        !(await ctx.ui.confirm(
          'Save pstack models?',
          'These selections apply to new and current Pi sessions.',
          timeout
        ))
      )
        return
      await saveModels({ ...chosen, defaults: modelDefaultsVersion })
      report(pi, ctx, 'Saved pstack model choices.')
    } catch (error) {
      if (!(error instanceof Error)) throw error
      ctx.ui.notify(
        error instanceof SyntaxError ? 'Invalid JSON. Review the role selections again.' : error.message,
        'error'
      )
      continue
    }
    await offerVerification(pi, ctx)
    return
  }
  report(pi, ctx, 'Pstack setup stopped after repeated invalid choices. No settings were written.')
}

export function registerSetup(pi: ExtensionAPI): void {
  let pending = false
  async function runSetup(ctx: ExtensionContext) {
    if (pending) throw new Error('Pstack setup is already open.')
    pending = true
    try {
      await setup(pi, ctx)
    } finally {
      pending = false
    }
  }
  pi.registerCommand('setup-pstack', {
    description: 'Configure and confirm the models and reasoning budget for pstack roles',
    handler: (_args, ctx) => runSetup(ctx)
  })
  pi.on('input', async (event, ctx) => {
    if (event.text.trim() !== '/skill:setup-pstack' || event.source === 'extension') return undefined
    await runSetup(ctx)
    return { action: 'handled' }
  })
  pi.registerTool({
    name: 'pstack_models',
    label: 'Pstack model roles',
    description: 'Read current role choices and panel seat counts before delegation. Does not write configuration.',
    parameters: Type.Object({}, { additionalProperties: false }),
    async execute(_id, _parameters, signal, _update, ctx) {
      signal?.throwIfAborted()
      const settings = await readModels()
      const fallback = suggestedChoices(settings, availableModels(ctx), settings.budget)
      const choices = roles.map((role) => `${role}: ${(settings.roles[role] ?? fallback[role])?.join(', ') || 'none'}`)
      return textResult(`Budget: ${settings.budget}\n${choices.join('\n')}`)
    }
  })
}
