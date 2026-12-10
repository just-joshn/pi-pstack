import { randomUUID } from 'node:crypto'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { StringEnum } from '@earendil-works/pi-ai'
import { type ExtensionAPI, withFileMutationQueue } from '@earendil-works/pi-coding-agent'
import { type Static, Type } from 'typebox'
import { type CatalogModel, isAboveRoleCap, modelKey, sessionModels, splitEffort } from './models.ts'
import { boundedText, OUTPUT_LIMIT_NOTE } from './output.ts'
import { getModelsRulePath } from './paths.ts'

/** Role labels and list roles from setup-pstack step 5; order is the order the rule is written in. */
export const ROLES = [
  'feature, refactoring',
  'bug-fix',
  'perf-issue',
  'hillclimb',
  'judgment and prose',
  'arena runners',
  'arena cross-judge pool',
  'swarm workers',
  'interrogate reviewers'
] as const
type Role = (typeof ROLES)[number]
const LIST_ROLES: ReadonlySet<Role> = new Set(['arena runners', 'arena cross-judge pool', 'interrogate reviewers'])
const BUDGET_EFFORT = { large: 'xhigh', medium: 'high', small: 'medium' } as const
const ALIASES: ReadonlySet<string> = new Set(['inherit-parent', 'auto'])
const MAX_LIST = 8
const FILE_MODE = 0o644

const RULE_HEADER = [
  '# pstack model configuration. One line per role. Delete a line to fall back to the skill default.',
  '# `inherit-parent` or `auto` as a value: the role runs on the parent chat model (omit pstack_task `model`). Alias entries in a panel list still count toward its fan-out.',
  '# defaults: 3'
]

const SetupParams = Type.Object({
  action: StringEnum(['list', 'write'] as const, {
    description: 'list: detected models and thinking levels. write: validate and write the pstack-models rule.'
  }),
  budget: Type.Optional(StringEnum(['large', 'medium', 'small'] as const)),
  roles: Type.Optional(
    Type.Array(
      Type.Object({
        role: Type.String({ description: `One of: ${ROLES.join('; ')}` }),
        values: Type.Array(Type.String({ description: '`<provider/id> <effort>`, `inherit-parent`, or `auto`' }))
      }),
      { description: 'Role lines for action="write". Omit a role to fall back to its skill default.' }
    )
  )
})
type SetupInput = Static<typeof SetupParams>
type RoleLine = NonNullable<SetupInput['roles']>[number]

const ROLE_SET: ReadonlySet<string> = new Set(ROLES)

// StringEnum schemas (docs/extensions.md#tool-definition) type as unknown under TypeBox's Static; Pi has already
// validated the value, so these guards only narrow the type.
function isBudget(value: unknown): value is keyof typeof BUDGET_EFFORT {
  return typeof value === 'string' && value in BUDGET_EFFORT
}

function isRole(value: string): value is Role {
  return ROLE_SET.has(value)
}

function checkValue(value: string, catalog: readonly CatalogModel[]): string | undefined {
  if (/\p{Cc}/u.test(value)) return `"${JSON.stringify(value).slice(1, -1)}" contains a control character`
  if (ALIASES.has(value)) return undefined
  const { base, effort } = splitEffort(value)
  if (!effort || !/\s/.test(value.trim())) return `"${value}" must be "<provider/id> <effort>", inherit-parent, or auto`
  const model = catalog.find((m) => modelKey(m) === base)
  if (!model) return `"${base}" is not an available Pi model`
  if (isAboveRoleCap(effort)) return `"${value}" is above xhigh; no role runs above xhigh`
  if (!model.thinkingLevels.includes(effort)) {
    return `${base} does not support "${effort}" (supports ${model.thinkingLevels.join(', ')})`
  }
  return undefined
}

export function validateRoleLines(lines: readonly RoleLine[], catalog: readonly CatalogModel[]): string[] {
  const seen = new Set<string>()
  const problems: string[] = []
  for (const line of lines) {
    if (!isRole(line.role)) problems.push(`Unknown role "${line.role}"`)
    else if (seen.has(line.role)) problems.push(`Role "${line.role}" appears twice`)
    else if (line.values.length === 0) problems.push(`Role "${line.role}" has no value`)
    else if (!LIST_ROLES.has(line.role) && line.values.length > 1) problems.push(`Role "${line.role}" takes one value`)
    else if (line.values.length > MAX_LIST) problems.push(`Role "${line.role}" lists more than ${MAX_LIST} values`)
    seen.add(line.role)
    for (const value of line.values) {
      const problem = checkValue(value.trim(), catalog)
      if (problem) problems.push(`${line.role}: ${problem}`)
    }
  }
  return problems
}

export function renderRule(budget: keyof typeof BUDGET_EFFORT, lines: readonly RoleLine[]): string {
  const byRole = new Map(lines.map((line) => [line.role, line.values.map((v) => v.trim()).join(', ')]))
  const body = ROLES.filter((role) => byRole.has(role)).map((role) => `${role}: ${byRole.get(role)}`)
  return [...RULE_HEADER, `# budget: ${budget} (${BUDGET_EFFORT[budget]})`, ...body, ''].join('\n')
}

/** Write to a sibling temp file, then rename, so a crash never leaves a half-written rule behind. */
export async function writeRuleAtomically(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const temp = `${path}.${randomUUID()}.tmp`
  try {
    await writeFile(temp, content, { mode: FILE_MODE, flag: 'wx' })
    await rename(temp, path)
  } finally {
    await rm(temp, { force: true })
  }
}

function describeCatalog(catalog: readonly CatalogModel[]): string {
  if (catalog.length === 0) return 'No authenticated Pi models detected. Ask the user which models they can use.'
  const lines = catalog.map((m) => `${modelKey(m)} — thinking: ${m.thinkingLevels.join(', ')}`)
  return [`Available Pi models (${catalog.length}):`, ...lines, 'Roles never run above xhigh.'].join('\n')
}

export function registerSetupTool(pi: ExtensionAPI): void {
  pi.registerTool({
    name: 'pstack_models',
    label: 'pstack Models',
    description:
      'setup-pstack support. action="list" detects authenticated Pi models and their real thinking levels. ' +
      'action="write" validates role lines against them and writes the pstack-models rule atomically. ' +
      OUTPUT_LIMIT_NOTE,
    parameters: SetupParams,
    executionMode: 'sequential',
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const catalog = sessionModels(ctx)
      if (params.action === 'list') {
        return {
          content: [{ type: 'text', text: boundedText(describeCatalog(catalog)) }],
          details: { models: catalog }
        }
      }
      const budget = params.budget
      if (!isBudget(budget)) throw new Error('budget is required for action="write".')
      const lines = params.roles ?? []
      const problems = validateRoleLines(lines, catalog)
      if (problems.length > 0) throw new Error(`Rule not written:\n- ${problems.join('\n- ')}`)
      const path = getModelsRulePath()
      const content = renderRule(budget, lines)
      await withFileMutationQueue(path, () => writeRuleAtomically(path, content))
      const text = `Wrote ${path}. It applies from the next turn.\n\n${content}`
      return { content: [{ type: 'text', text }], details: { path, content } }
    }
  })
}
