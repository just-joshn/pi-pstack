import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { getAdapterDocPath, getPotetoSkillPath } from './paths.ts'

interface ModeEntryData {
  readonly enabled: boolean
}

export interface ModeController {
  readonly isEnabled: () => boolean
}

const MODE_ENTRY_TYPE = 'pstack-pi-adaptor:mode'
const STATUS_KEY = 'pstack-pi-adaptor:mode'

function isModeEntryData(value: unknown): value is ModeEntryData {
  return typeof value === 'object' && value !== null && 'enabled' in value && typeof value.enabled === 'boolean'
}

function readBranchMode(ctx: ExtensionContext): boolean {
  let enabled = false
  for (const entry of ctx.sessionManager.getBranch()) {
    if (entry.type !== 'custom' || entry.customType !== MODE_ENTRY_TYPE) continue
    if (isModeEntryData(entry.data)) {
      enabled = entry.data.enabled
    }
  }
  return enabled
}

function syncModeUi(ctx: ExtensionContext, enabled: boolean): void {
  if (!ctx.hasUI) return
  ctx.ui.setStatus(STATUS_KEY, enabled ? 'poteto-mode' : undefined)
}

export function registerModeFeature(pi: ExtensionAPI): ModeController {
  let enabled = false

  const restore = (ctx: ExtensionContext) => {
    enabled = readBranchMode(ctx)
    syncModeUi(ctx, enabled)
  }

  pi.on('session_start', async (_event, ctx) => restore(ctx))
  pi.on('session_tree', async (_event, ctx) => restore(ctx))

  pi.registerCommand('poteto-mode', {
    description: 'Toggle persistent poteto-mode (--on, --off, status) or run one task in poteto-mode',
    handler: async (args, ctx) => {
      const trimmed = args.trim()
      if (trimmed === '--on' || trimmed === 'on') {
        enabled = true
        pi.appendEntry<ModeEntryData>(MODE_ENTRY_TYPE, { enabled })
        syncModeUi(ctx, enabled)
        if (ctx.hasUI) ctx.ui.notify('poteto-mode enabled for this session branch.', 'info')
        return
      }
      if (trimmed === '--off' || trimmed === 'off') {
        enabled = false
        pi.appendEntry<ModeEntryData>(MODE_ENTRY_TYPE, { enabled })
        syncModeUi(ctx, enabled)
        if (ctx.hasUI) ctx.ui.notify('poteto-mode disabled for this session branch.', 'info')
        return
      }
      if (trimmed === '' || trimmed === 'status') {
        if (ctx.hasUI) ctx.ui.notify(`poteto-mode is ${enabled ? 'ON' : 'OFF'}.`, 'info')
        return
      }
      const prompt = [
        `Read ${getAdapterDocPath()} and ${getPotetoSkillPath()} in full before acting.`,
        `Task: ${trimmed}`
      ].join('\n')
      pi.sendUserMessage(prompt, { deliverAs: 'followUp' })
    }
  })

  return {
    isEnabled: () => enabled
  }
}
