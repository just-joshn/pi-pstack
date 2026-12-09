import { readFile } from 'node:fs/promises'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import type { ModeController } from './mode.ts'
import { getAdapterDocPath, getModelsRulePath, getPackageRoot, getPotetoSkillPath } from './paths.ts'

const MAX_RULE_BYTES = 16_384

export async function readModelsRuleFile(rulePath: string): Promise<string | undefined> {
  try {
    const raw = await readFile(rulePath, 'utf8')
    const trimmed = raw.trim()
    if (trimmed.length === 0) return undefined
    return trimmed.length > MAX_RULE_BYTES ? trimmed.slice(0, MAX_RULE_BYTES) : trimmed
  } catch {
    return undefined
  }
}

export function buildSystemPromptAppendix(
  packageRoot: string,
  adapterPath: string,
  potetoSkillPath: string,
  modelsRule: string | undefined,
  potetoModeEnabled: boolean
): string {
  const sections: string[] = [
    [
      '## pstack-pi-adaptor Adapter Context',
      `- <pstack> package root: ${packageRoot}`,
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
        `Persistent poteto-mode is enabled for this session branch. Read ${adapterPath} and ${potetoSkillPath} in full and follow poteto-mode verbatim on every turn.`
      ].join('\n')
    )
  }

  return sections.join('\n\n')
}

export function registerRulesHook(pi: ExtensionAPI, mode: ModeController): void {
  pi.on('before_agent_start', async (event) => {
    const modelsRule = await readModelsRuleFile(getModelsRulePath())
    const appendix = buildSystemPromptAppendix(
      getPackageRoot(),
      getAdapterDocPath(),
      getPotetoSkillPath(),
      modelsRule,
      mode.isEnabled()
    )
    return {
      systemPrompt: `${event.systemPrompt}\n\n${appendix}`
    }
  })
}
