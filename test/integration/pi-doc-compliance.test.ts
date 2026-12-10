import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionToolContext
} from '@earendil-works/pi-coding-agent'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import pstackPiAdaptor from '../../extensions/pstack-pi-adaptor.ts'
import pstackReadonlyGate from '../../extensions/pstack-readonly-gate.ts'
import { createExtensionHarness, type ExtensionHarness, extractFirstText, extractTaskId } from '../helpers/mock-pi.ts'

// Each test name carries the DOC-* requirement IDs from parity/pi-doc-compliance.json that it proves against the
// pinned Pi docs. The fake child honours the `pi --mode json -p` contract in docs/json.md, one behaviour per marker.
const FAKE_PI = `#!/usr/bin/env node
const fs = require('node:fs'); const path = require('node:path')
const args = process.argv.slice(2)
const at = (flag) => args[args.indexOf(flag) + 1]
const usage = { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 3, cost: { total: 0.01 } }
const assistant = (text, extra = {}) => ({ type: 'message_end', message: { role: 'assistant', provider: 'faux',
  model: 'faux-1', usage, stopReason: 'stop', content: [{ type: 'text', text }], ...extra } })
const emit = (record, eol = '\\n') => process.stdout.write(JSON.stringify(record) + eol)
const modes = {
  MODE_BIG: () => emit(assistant(('line ' + 'x'.repeat(40) + '\\n').repeat(4000))),
  MODE_PROTOCOL: () => {
    emit({ type: 'session', version: 3, id: 'header' })
    emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'DELTA_ONLY' } })
    process.stderr.write(JSON.stringify(assistant('FROM_STDERR')) + '\\n')
    emit(assistant('left\\u2028right'), '\\r\\n')
  },
  MODE_RETRY: () => {
    emit(assistant('', { stopReason: 'error', errorMessage: 'overloaded' }))
    emit({ type: 'agent_end', messages: [], willRetry: true })
    emit({ type: 'auto_retry_start', attempt: 1, maxAttempts: 3, delayMs: 0, errorMessage: 'overloaded' })
    emit(assistant('recovered'))
    emit({ type: 'auto_retry_end', success: true, attempt: 2 })
    emit({ type: 'agent_settled', aborted: false })
  },
  MODE_FLOOD: () => {
    const noise = JSON.stringify({ type: 'tool_execution_update', pad: 'n'.repeat(1000) }) + '\\n'
    for (let i = 0; i < 4000; i += 1) { process.stdout.write(noise); process.stderr.write(noise) }
    emit(assistant('drained'))
  },
  MODE_STUBBORN: () => {
    process.on('SIGTERM', () => fs.writeFileSync(path.join(process.cwd(), 'sigterm.seen'), '1'))
    fs.writeFileSync(path.join(process.cwd(), 'child.pid'), String(process.pid))
    setInterval(() => {}, 1000)
  },
  MODE_SLEEP: () => { setTimeout(() => process.exit(0), 30000) },
  MODE_FAIL: () => { process.stderr.write('simulated failure\\n'); process.exit(1) }
}
let brief = ''
process.stdin.on('data', (c) => { brief += c })
process.stdin.on('end', () => {
  fs.mkdirSync(at('--session-dir'), { recursive: true })
  fs.writeFileSync(path.join(at('--session-dir'), '2026_' + at('--session-id') + '.jsonl'), '{}\\n')
  const mode = Object.keys(modes).find((name) => brief.includes(name))
  if (mode) modes[mode]()
  else emit(assistant('ARGS:' + JSON.stringify(args) + ' BRIEF:' + brief))
})
`
const ROOT = resolve(import.meta.dirname, '..', '..')
const PI_DOCS = join(ROOT, 'node_modules', '@earendil-works', 'pi-coding-agent', 'docs')
const HOST_PACKAGES = [
  '@earendil-works/pi-ai',
  '@earendil-works/pi-agent-core',
  '@earendil-works/pi-coding-agent',
  '@earendil-works/pi-tui',
  'typebox'
]
const SESSION_START_REASONS = ['startup', 'reload', 'new', 'resume', 'fork']
const STREAMING_EVENTS = [
  'message_update',
  'provider_stream_event',
  'tool_execution_update',
  'message_start',
  'message_end'
]
const TOOL_NAMES = ['pstack_ask', 'pstack_models', 'pstack_task', 'pstack_task_status', 'pstack_todo']
const COMMAND_NAMES = ['loop', 'poteto-mode', 'pstack-todos']
const UNICODE_LINE_SEPARATOR = 0x2028
const LINE_SEPARATOR = String.fromCodePoint(UNICODE_LINE_SEPARATOR)
const EXECUTABLE_MODE = 0o755
const SLOW_TEST_MS = 30_000
const MAX_SKILL_NAME = 64
const MAX_SKILL_DESCRIPTION = 1_024
const OVER_MAX_QUESTIONS = 11
const OVER_MAX_TODOS = 101
const TICK_MS = 5_000
const MAX_RUNNING_TASKS = 8
const PARALLEL_CALLS = 12
const ENV_SECRET = 'env-value-that-must-not-persist'

interface PackageJson {
  readonly version: string
  readonly keywords: readonly string[]
  readonly files: readonly string[]
  readonly dependencies?: Readonly<Record<string, string>>
  readonly devDependencies?: Readonly<Record<string, string>>
  readonly peerDependencies: Readonly<Record<string, string>>
  readonly bundledDependencies?: readonly string[]
  readonly bundleDependencies?: readonly string[]
  readonly pi: { readonly extensions: readonly string[]; readonly skills: readonly string[] }
}

function readPackage(path: string): PackageJson {
  const parsed: PackageJson = JSON.parse(readFileSync(path, 'utf8'))
  return parsed
}

function stub<T>(shape: Record<string, unknown>): T {
  const result: T = Object.assign(Object.create(null), shape)
  return result
}

function packageOf(specifier: string): string {
  const parts = specifier.split('/')
  return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : (parts[0] ?? specifier)
}

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { recursive: true, encoding: 'utf8' })
    .filter((name) => name.endsWith('.ts') && !name.split(sep).includes('node_modules'))
    .map((name) => join(directory, name))
}

/**
 * Bare (non-relative, non-builtin) module specifiers of a TypeScript file: `import … from`, `export … from`,
 * side-effect `import '…'`, and literal dynamic `import('…')`.
 */
function bareImports(file: string): string[] {
  const source = readFileSync(file, 'utf8')
  const patterns = [/\bfrom\s+['"]([^'"]+)['"]/g, /\bimport\s+['"]([^'"]+)['"]/g, /\bimport\(\s*['"]([^'"]+)['"]\s*\)/g]
  const specifiers = patterns.flatMap((pattern) => [...source.matchAll(pattern)].map((m) => m[1] ?? ''))
  return specifiers.filter((s) => !s.startsWith('.') && !/^(?:node|bun):/.test(s))
}

const EXTENSION_SOURCES = [...sourceFiles(join(ROOT, 'src')), ...sourceFiles(join(ROOT, 'extensions'))]
const PKG = readPackage(join(ROOT, 'package.json'))

describe('package manifest (docs/packages.md, docs/extensions.md#available-imports)', () => {
  it('[DOC-PKG-1][DOC-PKG-5] every runtime import is a Node built-in, host-provided, or a declared dependency', () => {
    const imported = new Set(EXTENSION_SOURCES.flatMap(bareImports).map(packageOf))
    expect(imported.size).toBeGreaterThan(0)
    const undeclared = [...imported].filter((name) => !HOST_PACKAGES.includes(name) && !PKG.dependencies?.[name])
    expect(undeclared).toEqual([])
  })

  it('[DOC-PKG-2][DOC-PKG-3][DOC-PKG-4] host packages are "*" peers, never dependencies or bundled', () => {
    const used = [...new Set(EXTENSION_SOURCES.flatMap(bareImports).map(packageOf))].filter((name) =>
      HOST_PACKAGES.includes(name)
    )
    expect(used).toContain('typebox')
    for (const name of used) expect(PKG.peerDependencies[name]).toBe('*')
    for (const name of HOST_PACKAGES) expect(PKG.dependencies?.[name]).toBeUndefined()
    expect([...(PKG.bundledDependencies ?? []), ...(PKG.bundleDependencies ?? [])]).toEqual([])
  })

  it('[DOC-PKG-16][DOC-PKG-17] TypeBox comes from `typebox` and no legacy package name is imported', () => {
    const typeImports = EXTENSION_SOURCES.flatMap((file) => [
      ...readFileSync(file, 'utf8').matchAll(/import\s+\{[^}]*\b(?:Type|Static|TSchema)\b[^}]*\}\s+from\s+'([^']+)'/g)
    ]).map((m) => m[1])
    expect(typeImports.length).toBeGreaterThan(0)
    expect(new Set(typeImports)).toEqual(new Set(['typebox']))
    const legacy = EXTENSION_SOURCES.flatMap(bareImports).filter((s) => /^@mariozechner\/|^@sinclair\//.test(s))
    expect(legacy).toEqual([])
  })

  it('[DOC-PKG-6][DOC-PKG-7][DOC-PKG-13] manifest paths are package-relative, exist, ship, and cover all resources', () => {
    const declared = [...PKG.pi.extensions, ...PKG.pi.skills]
    for (const path of declared) {
      expect(path.startsWith('/') || path.includes('..')).toBe(false)
      expect(existsSync(join(ROOT, path))).toBe(true)
      expect(PKG.files.some((entry) => `${path}/`.startsWith(entry))).toBe(true)
    }
    expect(PKG.pi.extensions.every((path) => path.endsWith('.ts'))).toBe(true)
    expect(['prompts', 'themes'].filter((name) => existsSync(join(ROOT, name)))).toEqual([])
  })

  it('[DOC-PKG-8][DOC-PKG-9] is gallery-discoverable and has a changelog entry for its version', () => {
    expect(PKG.keywords).toContain('pi-package')
    const headings = readFileSync(join(ROOT, 'CHANGELOG.md'), 'utf8').match(/^## .+$/gm) ?? []
    expect(headings.some((h) => h.startsWith(`## [${PKG.version}]`) || h.startsWith(`## ${PKG.version} `))).toBe(true)
  })
})

interface SkillInfo {
  readonly directory: string
  readonly file: string
  readonly raw: string
  readonly frontmatter: string
  readonly name: string
  readonly description: string
}

function field(frontmatter: string, key: string): string {
  return (frontmatter.match(new RegExp(`^${key}:\\s*(.+)$`, 'm'))?.[1] ?? '').trim().replace(/^["']|["']$/g, '')
}

function loadSkills(): SkillInfo[] {
  return readdirSync(join(ROOT, 'skills')).map((directory) => {
    const file = join(ROOT, 'skills', directory, 'SKILL.md')
    const raw = existsSync(file) ? readFileSync(file, 'utf8') : ''
    const frontmatter = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] ?? ''
    return {
      directory,
      file,
      raw,
      frontmatter,
      name: field(frontmatter, 'name'),
      description: field(frontmatter, 'description')
    }
  })
}

describe('distributed skills (docs/skills.md)', () => {
  const skills = loadSkills()

  it('[DOC-SKILL-1][DOC-SKILL-9] every skill is a directory containing SKILL.md with frontmatter', () => {
    expect(skills.length).toBeGreaterThan(0)
    expect(skills.filter((s) => !statSync(join(ROOT, 'skills', s.directory)).isDirectory())).toEqual([])
    expect(skills.filter((s) => s.frontmatter === '').map((s) => s.directory)).toEqual([])
  })

  it('[DOC-SKILL-2][DOC-SKILL-3][DOC-SKILL-4] names are valid, unique, and match the directory; descriptions exist and fit', () => {
    const badNames = skills.filter(
      (s) => !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(s.name) || s.name.length > MAX_SKILL_NAME || s.name !== s.directory
    )
    expect(badNames.map((s) => s.directory)).toEqual([])
    expect(new Set(skills.map((s) => s.name)).size).toBe(skills.length)
    const badDescriptions = skills.filter(
      (s) => s.description.length === 0 || s.description.length > MAX_SKILL_DESCRIPTION
    )
    expect(badDescriptions.map((s) => s.directory)).toEqual([])
  })

  it('[DOC-SKILL-6] relative links in every SKILL.md resolve to files inside the package', () => {
    const dead = skills.flatMap((s) =>
      [...s.raw.matchAll(/\]\((?!https?:|#|mailto:)([^)\s]+)\)/g)]
        .map((m) => resolve(dirname(s.file), (m[1] ?? '').split('#')[0] ?? ''))
        .filter((target) => !existsSync(target) || !target.startsWith(ROOT))
    )
    expect(dead).toEqual([])
  })

  it('[DOC-SKILL-7] no skill relies on allowed-tools, which Pi parses but ignores', () => {
    expect(skills.filter((s) => /^allowed-tools:/m.test(s.frontmatter)).map((s) => s.directory)).toEqual([])
  })

  it('[DOC-SKILL-10] third-party imports of bundled skill scripts are declared in a package.json inside the skill', () => {
    const scripts = sourceFiles(join(ROOT, 'skills'))
    const missing = scripts.flatMap((file) => {
      const skillRoot = join(ROOT, 'skills', file.slice(join(ROOT, 'skills').length + 1).split(sep)[0] ?? '')
      let directory = dirname(file)
      while (directory !== skillRoot && !existsSync(join(directory, 'package.json'))) directory = dirname(directory)
      const manifest = join(directory, 'package.json')
      const { dependencies = {}, devDependencies = {} } = existsSync(manifest) ? readPackage(manifest) : {}
      const declared = Object.keys({ ...dependencies, ...devDependencies })
      return bareImports(file)
        .map(packageOf)
        .filter((name) => !declared.includes(name))
    })
    expect(scripts.flatMap(bareImports).length).toBeGreaterThan(0)
    expect(missing).toEqual([])
  })
})

interface Recorded {
  readonly events: string[]
  readonly userMessages: { readonly content: unknown; readonly options: unknown }[]
  readonly sideEffects: string[]
}

/** Loads the extension against an API that records what mock-pi drops: event names and sendUserMessage options. */
function loadRecorded(): { recorded: Recorded; returned: unknown; commands: Map<string, CommandHandler> } {
  const recorded: Recorded = { events: [], userMessages: [], sideEffects: [] }
  const commands = new Map<string, CommandHandler>()
  const returned: unknown = pstackPiAdaptor(
    stub<ExtensionAPI>({
      on: (event: string) => recorded.events.push(event),
      registerTool: () => undefined,
      registerCommand: (name: string, options: { handler: CommandHandler }) => commands.set(name, options.handler),
      appendEntry: () => recorded.sideEffects.push('appendEntry'),
      appendUsage: () => recorded.sideEffects.push('appendUsage'),
      sendMessage: () => recorded.sideEffects.push('sendMessage'),
      sendUserMessage: (content: unknown, options: unknown) => recorded.userMessages.push({ content, options })
    })
  )
  return { recorded, returned, commands }
}

type CommandHandler = (args: string, ctx: ExtensionCommandContext) => Promise<void>

function resourceCounts(): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const kind of process.getActiveResourcesInfo()) counts[kind] = (counts[kind] ?? 0) + 1
  return counts
}

describe('factory and registration (docs/extensions.md)', () => {
  afterEach(() => vi.unstubAllEnvs())

  it('[DOC-PKG-12][DOC-LIFE-1] default-exports a synchronous factory that starts no timer, process, socket, or watcher', () => {
    const before = resourceCounts()
    const { recorded, returned } = loadRecorded()
    expect(resourceCounts()).toEqual(before)
    expect(returned).toBeUndefined()
    expect(recorded.sideEffects).toEqual([])
    expect(recorded.userMessages).toEqual([])
  })

  it('[DOC-LIFE-7] subscribes to no streaming event, so no handler can delay stream consumption', () => {
    const { recorded } = loadRecorded()
    expect(recorded.events).toContain('session_start')
    expect(recorded.events.filter((name) => STREAMING_EVENTS.includes(name))).toEqual([])
  })

  it('[DOC-TOOL-2][DOC-TOOL-4][DOC-TOOL-23] every tool has a name, label, description, and plain JSON Schema parameters, and is active by default', () => {
    const h = createExtensionHarness(ROOT)
    expect([...h.tools.keys()].sort()).toEqual(TOOL_NAMES)
    for (const [name, tool] of h.tools) {
      expect(tool.name).toBe(name)
      expect(tool.label.length).toBeGreaterThan(0)
      expect(tool.description.length).toBeGreaterThan(0)
      expect(JSON.parse(JSON.stringify(tool.parameters))).toMatchObject({ type: 'object', properties: {} })
      expect(JSON.parse(JSON.stringify(tool.parameters))).toEqual({ ...tool.parameters })
      expect(tool.defaultActive).not.toBe(false)
    }
  })

  it('[DOC-TOOL-7] tools that mutate shared in-memory or on-disk state run sequentially', () => {
    const h = createExtensionHarness(ROOT)
    expect(h.tools.get('pstack_todo')?.executionMode).toBe('sequential')
    expect(h.tools.get('pstack_models')?.executionMode).toBe('sequential')
  })

  it('[DOC-CMD-1][DOC-CMD-4] commands have a slash-free name, a description, and a handler, and shadow no built-in', () => {
    const h = createExtensionHarness(ROOT)
    const rows = readFileSync(join(PI_DOCS, 'slash-commands.md'), 'utf8').matchAll(/^\| `\/([a-z-]+)/gm)
    const builtIns = [...rows].map((m) => m[1])
    expect(builtIns).toContain('model')
    expect([...h.commands.keys()].sort()).toEqual(COMMAND_NAMES)
    for (const [name, command] of h.commands) {
      expect(name).toMatch(/^[a-z][a-z-]*$/)
      expect(builtIns).not.toContain(name)
      expect(command.description?.length).toBeGreaterThan(0)
      expect(typeof command.handler).toBe('function')
    }
  })
})

describe('read-only gate (docs/extensions.md#handler-composition)', () => {
  it('[DOC-SEC-8A] the tool_call gate blocks tools outside its allowlist and bash it cannot parse or does not list', () => {
    const handlers: ((event: unknown) => unknown)[] = []
    const on = (_event: string, handler: (event: unknown) => unknown) => handlers.push(handler)
    pstackReadonlyGate(stub<ExtensionAPI>({ on }))
    const decide = (toolName: string, input: Record<string, unknown>) =>
      handlers.map((handler) => handler({ type: 'tool_call', toolCallId: 'c', toolName, input }))
    expect(handlers).toHaveLength(1)
    expect(decide('bash', { command: 'git log --oneline | head -5' })).toEqual([undefined])
    expect(decide('read', { path: 'README.md' })).toEqual([undefined])
    const refused = ['rm -rf .', 'echo x > f', 'cat $(which sh)', 'unknown-binary', "echo 'open", 'ls; touch f']
    for (const command of refused) {
      expect(decide('bash', { command })).toEqual([expect.objectContaining({ block: true })])
    }
    for (const toolName of ['write', 'edit', 'pstack_task', 'tool_from_a_later_extension']) {
      expect(decide(toolName, {})).toEqual([expect.objectContaining({ block: true })])
    }
  })
})

let dir: string
let h: ExtensionHarness

async function installFakePi(): Promise<void> {
  dir = await mkdtemp(join(tmpdir(), 'pstack-doc-'))
  const bin = join(dir, 'fake-pi.cjs')
  await writeFile(bin, FAKE_PI)
  await chmod(bin, EXECUTABLE_MODE)
  vi.stubEnv('PI_PSTACK_PI_BIN', bin)
  h = createExtensionHarness(dir)
}

async function removeFakePi(): Promise<void> {
  await h.emit('session_shutdown', { reason: 'quit' }, h.makeCtx())
  vi.useRealTimers()
  vi.unstubAllEnvs()
  await rm(dir, { recursive: true, force: true })
}

type Ctx = ExtensionToolContext
type Result = Awaited<ReturnType<NonNullable<ReturnType<ExtensionHarness['tools']['get']>>['execute']>>

function call(name: string, params: Record<string, unknown>, ctx: Ctx = h.makeCtx(), signal?: AbortSignal) {
  const tool = h.tools.get(name)
  if (!tool) throw new Error(`Tool is not registered: ${name}`)
  return tool.execute('call', params, signal, undefined, ctx)
}

function command(name: string, args: string, ctx: ExtensionCommandContext = h.makeCmdCtx()): Promise<void> {
  const registered = h.commands.get(name)
  if (!registered) throw new Error(`Command is not registered: ${name}`)
  return registered.handler(args, ctx)
}

const TODO = { id: '1', content: 'Build', status: 'pending' }

describe('session state (docs/extensions.md#state-management, docs/session-format.md)', () => {
  beforeEach(installFakePi)
  afterEach(removeFakePi)

  it('[DOC-STATE-3][DOC-SESS-2][DOC-SESS-4] todo results carry the list in details; entries are JSON and namespaced', async () => {
    const result = await call('pstack_todo', { action: 'set', todos: [TODO] })
    expect(result.details).toEqual({ todos: [TODO] })
    await command('poteto-mode', '--on')
    await call('pstack_task', { prompt: 'hello' })
    expect(h.entries.length).toBeGreaterThan(2)
    for (const entry of h.entries) {
      expect(entry.customType).toMatch(/^pstack:[a-z-]+$/)
      expect(JSON.parse(JSON.stringify(entry.data))).toEqual(entry.data)
    }
  })

  it('[DOC-STATE-1][DOC-STATE-6][DOC-SESS-3] rebuilds from getBranch() only, keyed on its own customType, across compaction', async () => {
    const abandoned = { type: 'custom', customType: 'pstack:todos', data: { todos: [{ ...TODO, id: 'abandoned' }] } }
    const branch = [
      { type: 'custom', customType: 'pstack:todos', data: { todos: [{ ...TODO, id: 'stale' }] } },
      { type: 'custom', customType: 'pstack:todos', data: { todos: [TODO] } },
      { type: 'custom', customType: 'pi.virtual-model-state', data: { todos: [{ ...TODO, id: 'foreign' }] } },
      { type: 'custom_message', customType: 'pstack:todos', data: { todos: [{ ...TODO, id: 'message' }] } },
      { type: 'compaction', summary: 'earlier work', firstKeptEntryId: 'x' }
    ]
    const sessionManager = { getBranch: () => branch, getEntries: () => [...branch, abandoned] }
    await h.emit('session_start', { reason: 'resume' }, stub<Ctx>({ ...h.makeCtx(), sessionManager }))
    expect(extractFirstText(await call('pstack_todo', { action: 'list' }))).toBe('[ ] 1: Build')
  })

  it('[DOC-STATE-2][DOC-LIFE-4] a fresh instance restores todos, mode, and tasks on every session_start reason and on session_tree', async () => {
    await call('pstack_todo', { action: 'set', todos: [TODO] })
    await command('poteto-mode', '--on')
    const taskId = extractTaskId(await call('pstack_task', { prompt: 'hello' }))
    for (const reason of [...SESSION_START_REASONS, 'tree']) {
      const next = createExtensionHarness(dir)
      next.entries.push(...h.entries)
      const event = reason === 'tree' ? 'session_tree' : 'session_start'
      await next.emit(event, { reason }, next.makeCtx())
      const list = await next.tools
        .get('pstack_todo')
        ?.execute('l', { action: 'list' }, undefined, undefined, next.makeCtx())
      expect(extractFirstText(list)).toBe('[ ] 1: Build')
      expect(next.statuses.get('pstack:mode')).toBe('poteto-mode')
      const tasks = await next.tools
        .get('pstack_task_status')
        ?.execute('s', { action: 'list' }, undefined, undefined, next.makeCtx())
      expect(extractFirstText(tasks)).toContain(`${taskId} [completed] (general)`)
    }
  })

  it('[DOC-STATE-9] an ephemeral session with no session file still runs tasks and removes its transcripts on shutdown', async () => {
    const text = extractFirstText(await call('pstack_task', { prompt: 'hello' }, h.makeCtx()))
    const transcript = text.match(/^session: (.+)$/m)?.[1] ?? ''
    expect(transcript.startsWith(join(tmpdir(), 'pstack-subagents-'))).toBe(true)
    expect(existsSync(transcript)).toBe(true)
    await h.emit('session_shutdown', { reason: 'quit' }, h.makeCtx())
    expect(existsSync(dirname(transcript))).toBe(false)
  })
})

function throwingUi(): Record<string, unknown> {
  const fail = (method: string) => () => {
    throw new Error(`ctx.ui.${method} called without UI`)
  }
  return Object.fromEntries(
    ['select', 'confirm', 'input', 'editor', 'notify', 'setStatus', 'setWidget', 'custom'].map((m) => [m, fail(m)])
  )
}

describe('UI and modes (docs/extensions.md#mode-behavior, docs/rpc-extension-ui.md)', () => {
  beforeEach(installFakePi)
  afterEach(removeFakePi)

  it('[DOC-UI-1][DOC-MODE-1] with hasUI false no ctx.ui method is called by any handler, command, or tool', async () => {
    const ui = throwingUi()
    const ctx = stub<Ctx>({ ...h.makeCtx({ hasUi: false, mode: 'json' }), ui })
    const cmd = stub<ExtensionCommandContext>({ ...h.makeCmdCtx({ hasUi: false, mode: 'print' }), ui })
    await h.emit('session_start', { reason: 'startup' }, ctx)
    await h.emit('session_tree', {}, ctx)
    await call('pstack_todo', { action: 'set', todos: [TODO] }, ctx)
    for (const args of ['--on', 'status', '--off']) await command('poteto-mode', args, cmd)
    await command('pstack-todos', '', cmd)
    for (const args of ['until done', 'status', 'stop']) await command('loop', args, cmd)
    await h.emit('agent_settled', { aborted: false }, ctx)
    const question = { id: 'q', prompt: 'Pick', options: [{ id: 'a', label: 'A' }] }
    const asked = await call('pstack_ask', { questions: [question] }, ctx)
    expect(asked.details).toEqual({ nonInteractive: true, answers: {} })
    await h.emit('session_shutdown', { reason: 'quit' }, ctx)
    expect(h.notifications).toEqual([])
  })

  it('[DOC-UI-5][DOC-UI-8][DOC-TOOL-20] dialogs receive the tool abort signal, cancelled dialogs yield no answer, and an aborted call opens none', async () => {
    const seen: unknown[] = []
    const dialog = async (_title: string, _body: unknown, options: unknown) => {
      seen.push(options)
      return undefined
    }
    const ctx = stub<Ctx>({ ...h.makeCtx(), ui: { select: dialog, input: dialog } })
    const controller = new AbortController()
    const question = { id: 'q', prompt: 'Pick', options: [{ id: 'a', label: 'A' }] }
    const cancelled = await call('pstack_ask', { questions: [question] }, ctx, controller.signal)
    expect(seen).toEqual([{ signal: controller.signal }])
    expect(extractFirstText(cancelled)).toBe('q: (none)')
    controller.abort()
    await call('pstack_ask', { questions: [question] }, ctx, controller.signal)
    expect(seen).toHaveLength(1)
  })

  it('[DOC-UI-3][DOC-UI-9][DOC-UI-10] widgets are string arrays, and statuses and widgets are cleared with undefined', async () => {
    vi.useFakeTimers()
    await call('pstack_todo', { action: 'set', todos: [TODO] })
    expect(h.widgets.get('pstack:todos')).toEqual(['[ ] Build'])
    expect(h.statuses.get('pstack:todos')).toBe('todos 0/1')
    await call('pstack_todo', { action: 'clear' })
    expect([h.widgets.has('pstack:todos'), h.widgets.get('pstack:todos')]).toEqual([true, undefined])
    expect([h.statuses.has('pstack:todos'), h.statuses.get('pstack:todos')]).toEqual([true, undefined])
    await command('loop', '5s tick')
    expect(h.statuses.get('pstack:loop')).toBe('loop (20 left)')
    await h.emit('session_shutdown', { reason: 'reload' }, h.makeCtx())
    expect([h.statuses.has('pstack:loop'), h.statuses.get('pstack:loop')]).toEqual([true, undefined])
  })
})

describe('lifecycle and messaging (docs/extensions.md)', () => {
  beforeEach(installFakePi)
  afterEach(removeFakePi)

  it(
    '[DOC-LIFE-2] session_shutdown is idempotent, clears the loop timer, and kills running children',
    async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
      await command('loop', '5s tick')
      const started = await call(
        'pstack_task',
        { prompt: 'MODE_STUBBORN', background: true },
        h.makeCtx({ mode: 'rpc' })
      )
      await vi.waitFor(() => expect(existsSync(join(dir, 'child.pid'))).toBe(true))
      const pid = Number(readFileSync(join(dir, 'child.pid'), 'utf8'))
      await h.emit('session_shutdown', { reason: 'quit' }, h.makeCtx())
      await h.emit('session_shutdown', { reason: 'quit' }, h.makeCtx())
      vi.advanceTimersByTime(TICK_MS * 2)
      expect(h.sentMessages).toEqual([])
      expect(() => process.kill(pid, 0)).toThrow()
      const status = await call('pstack_task_status', { action: 'get', taskId: extractTaskId(started) })
      expect(extractFirstText(status)).toContain('status: aborted')
    },
    SLOW_TEST_MS
  )

  it('[DOC-LIFE-11] before_agent_start edits only its own prompt section and returns no replacement prompt', async () => {
    const event = {
      systemPrompt: 'base',
      systemPromptOptions: { sections: { other: 'kept' }, promptGuidelines: ['keep'], selectedTools: ['read'] }
    }
    const results = await h.emit('before_agent_start', event, h.makeCtx())
    expect(results).toEqual([undefined])
    expect(Object.keys(event.systemPromptOptions.sections).sort()).toEqual(['other', 'pstack'])
    expect(event.systemPromptOptions.sections.other).toBe('kept')
    expect(event.systemPromptOptions).toMatchObject({ promptGuidelines: ['keep'], selectedTools: ['read'] })
    expect(event.systemPrompt).toBe('base')
  })
})

describe('loops and user messages (docs/extensions.md#pisendusermessagecontent-options)', () => {
  beforeEach(installFakePi)
  afterEach(removeFakePi)

  it('[DOC-LIFE-13] a self-paced loop continues on agent_settled, never on agent_end', async () => {
    await command('loop', 'until done')
    expect(h.sentMessages).toHaveLength(1)
    await h.emit('agent_end', { messages: [] }, h.makeCtx())
    expect(h.sentMessages).toHaveLength(1)
    await h.emit('agent_settled', { aborted: false }, h.makeCtx())
    expect(h.sentMessages).toHaveLength(2)
  })

  it('[DOC-MSG-4] sendUserMessage carries deliverAs whenever the agent is not idle', async () => {
    const { recorded, commands } = loadRecorded()
    const busy = h.makeCmdCtx({ idle: false })
    await commands.get('loop')?.('until done', busy)
    await commands.get('poteto-mode')?.('fix the bug', busy)
    expect(recorded.userMessages).toHaveLength(2)
    for (const sent of recorded.userMessages) expect(sent.options).toMatchObject({ deliverAs: 'followUp' })
    expect(recorded.userMessages[0]?.options).toEqual({ expandPromptTemplates: true, deliverAs: 'followUp' })
    await commands.get('loop')?.('until done', h.makeCmdCtx({ idle: true }))
    expect(recorded.userMessages.at(-1)?.options).toEqual({ expandPromptTemplates: true })
    await commands.get('loop')?.('stop', h.makeCmdCtx())
  })
})

describe('tool contract (docs/extensions.md#custom-tools)', () => {
  beforeEach(installFakePi)
  afterEach(removeFakePi)

  it('[DOC-TOOL-1][DOC-TOOL-5][DOC-CLI-4] every tool runs without a signal or onUpdate and returns content plus details, partials included, and task ids are 12 hex characters', async () => {
    const partials: Result[] = []
    const task = await h.tools
      .get('pstack_task')
      ?.execute('t', { prompt: 'hello' }, undefined, (partial) => partials.push(partial), h.makeCtx())
    const question = { id: 'q', prompt: 'Pick', options: [{ id: 'a', label: 'A' }] }
    const results = [
      task,
      await call('pstack_task_status', { action: 'list' }),
      await call('pstack_task_status', { action: 'get', taskId: extractTaskId(task) }),
      await call('pstack_todo', { action: 'list' }),
      await call('pstack_models', { action: 'list' }),
      await call('pstack_ask', { questions: [question] }),
      await call('pstack_ask', { questions: [question] }, h.makeCtx({ hasUi: false })),
      ...partials
    ]
    expect(partials.length).toBeGreaterThan(0)
    for (const result of results) {
      expect(result?.content).toEqual([{ type: 'text', text: expect.any(String) }])
      expect(result?.details).toEqual(expect.any(Object))
    }
    expect(extractTaskId(task)).toMatch(/^[0-9a-f]{12}$/)
  })

  it('[DOC-TOOL-3][DOC-TOOL-6] constraints the schema cannot express are checked in execute(), and failures throw', async () => {
    const question = { id: 'q', prompt: 'Pick', options: [] }
    const tooMany = Array.from({ length: OVER_MAX_QUESTIONS }, () => question)
    await expect(call('pstack_ask', { questions: tooMany })).rejects.toThrow(/between 1 and 10/)
    const todos = Array.from({ length: OVER_MAX_TODOS }, (_, i) => ({ ...TODO, id: String(i) }))
    await expect(call('pstack_todo', { action: 'set', todos })).rejects.toThrow(/maximum of 100/)
    const roles = [{ role: 'not-a-role', values: ['auto'] }]
    await expect(call('pstack_models', { action: 'write', budget: 'small', roles })).rejects.toThrow(/Unknown role/)
    await expect(call('pstack_task', { prompt: 'MODE_FAIL' })).rejects.toThrow(/status: failed[\s\S]*simulated failure/)
    const clamped = await call('pstack_task', { prompt: 'hello', timeoutSeconds: -1 })
    expect(extractFirstText(clamped)).toContain('status: completed')
  })
})

describe('tool concurrency and output limits (docs/extensions.md#output-truncation)', () => {
  beforeEach(installFakePi)
  afterEach(removeFakePi)

  it('[DOC-TOOL-7B] parallel pstack_task calls respect the running cap and share one ephemeral transcript directory', async () => {
    const ctx = h.makeCtx({ mode: 'rpc' })
    const calls = Array.from({ length: PARALLEL_CALLS }, () =>
      call('pstack_task', { prompt: 'MODE_SLEEP', background: true }, ctx)
    )
    const settled = await Promise.allSettled(calls)
    expect(settled.filter((outcome) => outcome.status === 'fulfilled')).toHaveLength(MAX_RUNNING_TASKS)
    const rejected = settled.filter((outcome) => outcome.status === 'rejected')
    for (const outcome of rejected) expect(String(outcome.reason)).toContain('tasks are already running')
    const next = createExtensionHarness(dir)
    const run = (prompt: string) =>
      next.tools.get('pstack_task')?.execute('p', { prompt }, undefined, undefined, next.makeCtx())
    const pair = await Promise.all([run('one'), run('two')])
    const directories = pair.map((result) => dirname(extractFirstText(result).match(/^session: (.+)$/m)?.[1] ?? ''))
    expect(directories[0]).toBe(directories[1])
    await next.emit('session_shutdown', { reason: 'quit' }, next.makeCtx())
    expect(existsSync(directories[0] ?? '')).toBe(false)
  })

  it('[DOC-TOOL-9][DOC-TOOL-10] pstack_task truncates to the built-in limits and tells the model where the full output is', async () => {
    const text = extractFirstText(await call('pstack_task', { prompt: 'MODE_BIG' }))
    const [body = '', notice = ''] = text.split('\n\n[Output truncated.')
    expect(Buffer.byteLength(body)).toBeLessThanOrEqual(DEFAULT_MAX_BYTES)
    expect(Buffer.byteLength(body)).toBeGreaterThan(DEFAULT_MAX_BYTES / 2)
    expect(body.split('\n').length).toBeLessThanOrEqual(DEFAULT_MAX_LINES)
    const transcript = notice.match(/Read the full transcript at (.+)\.\]$/)?.[1] ?? ''
    expect(existsSync(transcript)).toBe(true)
  })
})

describe('subagent accounting and data handling (docs/extensions.md#piappendusagerecord, docs/security.md)', () => {
  beforeEach(installFakePi)
  afterEach(removeFakePi)

  it('[DOC-USAGE-1][DOC-USAGE-2][DOC-USAGE-3] records each child response once through appendUsage, in the documented shape', async () => {
    const result = await call('pstack_task', { prompt: 'hello', agent: 'comment-sicko' })
    const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01 }
    expect(h.usages).toEqual([
      {
        kind: 'subagent',
        provider: 'faux',
        model: 'faux-1',
        usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 3, cost },
        note: `comment-sicko ${extractTaskId(result)}`
      }
    ])
    expect(Object.keys(result ?? {})).not.toContain('usage')
  })

  it('[DOC-MODEL-2] a session without an active model or thinking level starts the child without --model or --thinking', async () => {
    const ctx = stub<Ctx>({ ...h.makeCtx(), model: undefined, thinkingLevel: undefined })
    const text = extractFirstText(await call('pstack_task', { prompt: 'hello' }, ctx))
    expect(text).toContain('status: completed')
    expect(text).not.toContain('"--model"')
    expect(text).not.toContain('"--thinking"')
  })

  it('[DOC-SEC-7] persisted task entries and usage records hold neither the brief nor environment values', async () => {
    vi.stubEnv('PSTACK_DOC_TEST_VALUE', ENV_SECRET)
    const next = createExtensionHarness(dir)
    await next.tools
      .get('pstack_task')
      ?.execute('t', { prompt: 'brief-text-that-must-not-persist' }, undefined, undefined, next.makeCtx())
    const persisted = JSON.stringify([next.entries, next.usages])
    expect(next.entries.at(-1)).toMatchObject({ customType: 'pstack:task', data: { status: 'completed' } })
    expect(persisted).not.toContain('brief-text-that-must-not-persist')
    expect(persisted).not.toContain(ENV_SECRET)
    await next.emit('session_shutdown', { reason: 'quit' }, next.makeCtx())
  })
})

describe('child process protocol (docs/json.md, docs/rpc.md)', () => {
  beforeEach(installFakePi)
  afterEach(removeFakePi)

  it('[DOC-EXEC-3][DOC-EXEC-5][DOC-EXEC-6][DOC-EXEC-8] takes the final text from stdout message_end, past the header, deltas, CRLF, U+2028, and stderr', async () => {
    const text = extractFirstText(await call('pstack_task', { prompt: 'MODE_PROTOCOL' }))
    expect(text).toContain('status: completed')
    expect(text.endsWith(`left${LINE_SEPARATOR}right`)).toBe(true)
    expect(text).not.toContain('DELTA_ONLY')
    expect(text).not.toContain('FROM_STDERR')
  })

  it('[DOC-EXEC-7][DOC-EXEC-11] waits past agent_end and a retried error for the settled result', async () => {
    const text = extractFirstText(await call('pstack_task', { prompt: 'MODE_RETRY' }))
    expect(text).toContain('status: completed')
    expect(text.endsWith('recovered')).toBe(true)
    expect(h.usages).toHaveLength(2)
  })

  it('[DOC-EXEC-4] drains megabytes of child stdout and stderr without stalling the child', async () => {
    const text = extractFirstText(await call('pstack_task', { prompt: 'MODE_FLOOD' }))
    expect(text).toContain('status: completed')
    expect(text.endsWith('drained')).toBe(true)
  })

  it(
    '[DOC-EXEC-14] stops a child with SIGTERM first and still ends one that ignores it',
    async () => {
      const started = await call(
        'pstack_task',
        { prompt: 'MODE_STUBBORN', background: true },
        h.makeCtx({ mode: 'rpc' })
      )
      await vi.waitFor(() => expect(existsSync(join(dir, 'child.pid'))).toBe(true))
      const pid = Number(readFileSync(join(dir, 'child.pid'), 'utf8'))
      const stopped = await call('pstack_task_status', { action: 'stop', taskId: extractTaskId(started) })
      expect(extractFirstText(stopped)).toContain('status: aborted')
      // Windows has no catchable SIGTERM; Node ends the process there, so only POSIX can observe the polite signal.
      expect(existsSync(join(dir, 'sigterm.seen'))).toBe(process.platform !== 'win32')
      expect(() => process.kill(pid, 0)).toThrow()
    },
    SLOW_TEST_MS
  )
})
