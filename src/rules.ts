import { readFile } from 'node:fs/promises'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import type { ModeController } from './mode.ts'
import { getAdapterDocPath, getModelsRulePath, getPackageRoot, getPotetoSkillPath } from './paths.ts'

const MAX_RULE_CHARS = 16_384
/** System prompt section tag; Pi wraps it as `<pstack>…</pstack>` and patches only this section on change. */
export const PSTACK_SECTION = 'pstack'

export async function readModelsRuleFile(rulePath: string): Promise<string | undefined> {
  try {
    const trimmed = (await readFile(rulePath, 'utf8')).trim()
    if (trimmed.length === 0) return undefined
    return trimmed.slice(0, MAX_RULE_CHARS)
  } catch {
    return undefined
  }
}

export function buildSystemPromptAppendix(modelsRule: string | undefined, potetoModeEnabled: boolean): string {
  const adapterPath = getAdapterDocPath()
  const sections: string[] = [
    [
      '## pstack Adapter Context',
      `- <pstack> package root: ${getPackageRoot()}`,
      `- Pi harness adapter: ${adapterPath}`,
      '- When following any pstack skill, read the Pi harness adapter once per session to map Cursor tool, subagent, model, and path names to Pi.'
    ].join('\n')
  ]
  if (modelsRule) {
    sections.push(['## pstack Per-Role Model Configuration', modelsRule].join('\n\n'))
  }
  if (potetoModeEnabled) {
    sections.push(
      [
        '## Active Mode: poteto-mode',
        `Persistent poteto-mode is enabled for this session branch. Read ${adapterPath} and ${getPotetoSkillPath()} in full and follow poteto-mode verbatim on every turn.`
      ].join('\n')
    )
  }
  return sections.join('\n\n')
}

/**
 * Pi's equivalent of an always-applied rule: the models rule is reread every run, so setup-pstack edits apply on
 * the next turn. Editing `sections` (not returning `systemPrompt`) is what docs/extensions.md#before_agent_start
 * prefers, since Pi then patches one section instead of replacing the cached prompt.
 */
export function registerRulesHook(pi: ExtensionAPI, mode: ModeController): void {
  pi.on('before_agent_start', async (event) => {
    const modelsRule = await readModelsRuleFile(getModelsRulePath())
    event.systemPromptOptions.sections[PSTACK_SECTION] = buildSystemPromptAppendix(modelsRule, mode.isEnabled())
  })
}
