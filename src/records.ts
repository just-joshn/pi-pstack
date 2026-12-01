import { appendFile, mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { Text } from '@earendil-works/pi-tui'
import { Type } from 'typebox'

import { packageFile } from './lib/resources.ts'
import { type BennyKind, isJobKind } from './lib/jobs.ts'
import { sanitizeTerminal } from './lib/text.ts'
import { isRecord } from './lib/validation.ts'
import { artifacts, hasErrorCode, type Notify, result, tsvRow } from './support.ts'

/** Bounds for `pstack_history`: default entry count and per-entry text. */
const DEFAULT_HISTORY_LIMIT = 20
const ENTRY_TEXT_LIMIT = 4_000

const bennyDrafts: Record<BennyKind, { name: string; template: string; tools: string[] }> = {
  'benny-triage': {
    name: 'benny-triage',
    template: 'triage-automation-prompt.md',
    tools: ['read', 'grep', 'find', 'ls', 'bash']
  },
  'benny-repro': {
    name: 'benny-reproduce',
    template: 'reproduce-automation-prompt.md',
    tools: ['read', 'grep', 'find', 'ls', 'bash', 'edit', 'write']
  }
}
const promptTemplate = async (file: string) =>
  (await packageFile(`automations/benny/templates/${file}`))
    .split('\n')
    .filter((line) => !line.startsWith('# ') && !line.startsWith('> '))
    .join('\n')
    .trim()
async function draftFields(kind: BennyKind | 'custom') {
  if (kind === 'custom')
    return {
      tools: [],
      instructions: 'Supply explicit task, approved tools, trigger and finish predicate.'
    }
  const { name, template, tools } = bennyDrafts[kind]
  return {
    name,
    tools,
    instructions: await promptTemplate(template),
    config: { sourceChannel: '', defaultBranch: '' }
  }
}

function registerAutomationDraft(pi: ExtensionAPI, notify: Notify) {
  pi.registerCommand('pstack-automation', {
    description: 'Draft a headless Pi automation (disabled)',
    handler: async (args, ctx) => {
      const kind = args.trim()
      if (!isJobKind(kind)) return notify(ctx, 'Choose benny-triage, benny-repro, or custom.')
      const path = join(artifacts(ctx), `${kind}.job.json`)
      const job = { version: 1, enabled: false, kind, cwd: ctx.cwd, ...(await draftFields(kind)) }
      await mkdir(dirname(path), { recursive: true, mode: 0o700 })
      await writeFile(path, JSON.stringify(job, null, 2), { flag: 'wx', mode: 0o600 })
      notify(ctx, `Disabled draft: ${path}. No job was enabled and no watcher was started.`)
    }
  })
}

const DECISION_ENTRY = 'pstack.decision'
const VERDICT_ENTRY = 'pstack.verdict'
const AUTHORIZATION_ENTRY = 'pstack.authorization'
const DECISION_CARD_LIMIT = 220
const SHORT_SHA_LENGTH = 8

function auditCard(line: string, theme: Parameters<Parameters<ExtensionAPI['registerEntryRenderer']>[1]>[2]) {
  return new Text(theme.fg('dim', sanitizeTerminal(line, DECISION_CARD_LIMIT).replace(/\s+/g, ' ')), 0, 0)
}

function authorizationDetail(data: Record<string, unknown>) {
  const { action } = data
  if ((action === 'start-run' || action === 'resume-run') && typeof data.route === 'string')
    return [data.route, typeof data.goal === 'string' ? data.goal : ''].filter(Boolean).join(' | ')
  if (action === 'ship' && typeof data.base === 'string' && Array.isArray(data.targets)) {
    const prs = data.targets
      .filter((t): t is Record<string, unknown> => isRecord(t) && typeof t.number === 'number')
      .map((t) => `#${t.number}`)
    return prs.length ? `${data.base} | ${prs.join(', ')}` : data.base
  }
  if (action === 'mcp-worker' && Array.isArray(data.servers)) {
    const names = data.servers
      .filter((s): s is Record<string, unknown> => isRecord(s) && typeof s.name === 'string')
      .map((s) => s.name)
    return names.join(', ')
  }
  if (action === 'remove-worktree' && typeof data.path === 'string')
    return [data.path, typeof data.head === 'string' ? data.head.slice(0, SHORT_SHA_LENGTH) : '']
      .filter(Boolean)
      .join(' | ')
  if (action === 'start-loop' && typeof data.seconds === 'number') {
    const cadence = typeof data.max === 'number' ? `${data.seconds}s x${data.max}` : `${data.seconds}s`
    return [cadence, typeof data.predicate === 'string' ? data.predicate : ''].filter(Boolean).join(' | ')
  }
  return ''
}

function registerAuditCards(pi: ExtensionAPI) {
  pi.registerEntryRenderer(DECISION_ENTRY, (entry, _options, theme) => {
    const data: unknown = entry.data
    if (!isRecord(data)) return undefined
    const { phase, decision, result } = data
    if (typeof phase !== 'string' || typeof decision !== 'string' || typeof result !== 'string') return undefined
    return auditCard(`${phase} | ${decision} | ${result}`, theme)
  })
  pi.registerEntryRenderer(VERDICT_ENTRY, (entry, _options, theme) => {
    const data: unknown = entry.data
    if (!isRecord(data)) return undefined
    const { number, head, verdict } = data
    if (typeof number !== 'number' || typeof head !== 'string' || typeof verdict !== 'string') return undefined
    return auditCard(`verdict | #${number} ${head.slice(0, SHORT_SHA_LENGTH)} | ${verdict}`, theme)
  })
  pi.registerEntryRenderer(AUTHORIZATION_ENTRY, (entry, _options, theme) => {
    const data: unknown = entry.data
    if (!isRecord(data) || typeof data.action !== 'string' || !data.action.trim()) return undefined
    const detail = authorizationDetail(data)
    return auditCard(detail ? `authorization | ${data.action} | ${detail}` : `authorization | ${data.action}`, theme)
  })
}

function registerDecisionLog(pi: ExtensionAPI) {
  registerAuditCards(pi)
  pi.registerTool({
    name: 'pstack_log',
    label: 'Pstack decision log',
    description: 'Append a timestamped decision with phase, rationale, evidence and result to a session TSV.',
    executionMode: 'sequential',
    parameters: Type.Object({
      phase: Type.String(),
      decision: Type.String(),
      reason: Type.String(),
      evidence: Type.String(),
      result: Type.String()
    }),
    async execute(_id, p, _signal, _update, ctx) {
      const dir = artifacts(ctx)
      await mkdir(dir, { recursive: true, mode: 0o700 })
      const path = join(dir, 'decisions.tsv')
      try {
        const header = await packageFile('skills/show-me-your-work/references/decision-log-template.tsv')
        await writeFile(path, header, {
          flag: 'wx',
          mode: 0o600
        })
      } catch (e) {
        if (!hasErrorCode(e, 'EEXIST')) throw e
      }
      const timestamp = new Date().toISOString()
      await appendFile(path, tsvRow([timestamp, p.phase, p.decision, p.reason, p.evidence, p.result]))
      pi.appendEntry(DECISION_ENTRY, {
        phase: p.phase.slice(0, DECISION_CARD_LIMIT),
        decision: p.decision.slice(0, DECISION_CARD_LIMIT),
        result: p.result.slice(0, DECISION_CARD_LIMIT)
      })
      return result(path)
    }
  })
}

function registerHistory(pi: ExtensionAPI) {
  pi.registerTool({
    name: 'pstack_history',
    label: 'Pstack session history',
    description:
      'Read bounded current branch session entries and artifact directory; use Pi resume/tree for other sessions.',
    parameters: Type.Object({ limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })) }),
    async execute(_id, p, _signal, _update, ctx) {
      const entries = ctx.sessionManager
        .getBranch()
        .slice(-(p.limit ?? DEFAULT_HISTORY_LIMIT))
        .map((e) => ({ type: e.type, id: e.id, data: JSON.stringify(e).slice(0, ENTRY_TEXT_LIMIT) }))
      return result({
        session: ctx.sessionManager.getSessionFile(),
        artifacts: artifacts(ctx),
        entries
      })
    }
  })
}

export function registerRecords(pi: ExtensionAPI, notify: Notify) {
  registerAutomationDraft(pi, notify)
  registerDecisionLog(pi)
  registerHistory(pi)
}
