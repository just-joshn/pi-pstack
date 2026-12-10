import { type ExtensionAPI, isToolCallEventType } from '@earendil-works/pi-coding-agent'

/**
 * Read-only subagents keep `bash`, as Claude Code's Explore agent does, so they can run `git log` or `rg`. This
 * gate, loaded only into read-only children, is what makes that safe: it blocks every tool outside the allowlist
 * (so an extension that re-enables a write tool gains nothing) and every bash command it cannot prove read-only.
 * It fails closed: anything the small tokenizer does not model is refused, with a reason the agent can act on.
 */
export const READONLY_TOOLS: readonly string[] = ['read', 'grep', 'find', 'ls', 'bash']
const READONLY_TOOL_SET: ReadonlySet<string> = new Set(READONLY_TOOLS)

const SAFE_COMMANDS: ReadonlySet<string> = new Set([
  'basename',
  'cat',
  'cut',
  'diff',
  'dirname',
  'echo',
  'find',
  'git',
  'grep',
  'head',
  'jq',
  'ls',
  'nl',
  'pwd',
  'realpath',
  'rg',
  'sort',
  'stat',
  'tail',
  'tr',
  'tree',
  'wc'
])
const GIT_READ: ReadonlySet<string> = new Set([
  'blame',
  'cat-file',
  'describe',
  'diff',
  'grep',
  'log',
  'ls-files',
  'ls-tree',
  'merge-base',
  'rev-list',
  'rev-parse',
  'shortlog',
  'show',
  'status'
])
interface BannedFlags {
  /** Long options that write files or run programs. Any abbreviation of one is banned too: git and GNU tools
   * accept unambiguous prefixes, so `--op` means `--open-files-in-pager`. */
  readonly long?: readonly string[]
  /** A short-option word, including a bundle such as `-lOrm`, that contains a dangerous letter. */
  readonly short?: RegExp
  /** Single-dash words matched whole (find's primaries take no abbreviation). */
  readonly exact?: RegExp
}
const BANNED: Readonly<Record<string, BannedFlags>> = {
  find: { exact: /^-(?:exec|execdir|ok|okdir|delete|fprint|fprint0|fprintf|fls)$/ },
  git: {
    long: ['output', 'open-files-in-pager', 'ext-diff', 'textconv', 'exec-path', 'upload-pack'],
    short: /^-[^-]*O/
  },
  rg: { long: ['pre', 'pre-glob', 'hostname-bin'] },
  sort: { long: ['output', 'compress-program'], short: /^-[^-]*o/ },
  tree: { short: /^-[^-]*[oR]/ }
}

function isBanned(flags: BannedFlags, word: string): boolean {
  if (word.startsWith('--')) {
    const name = word.slice(2).split('=')[0] ?? ''
    return name.length > 0 && (flags.long ?? []).some((option) => option.startsWith(name))
  }
  return Boolean(flags.short?.test(word) || flags.exact?.test(word))
}
/** Commands whose flags can write, so an unquoted glob that expands to a file named like a flag is refused. */
const GLOB_SENSITIVE: ReadonlySet<string> = new Set(['find', 'git', 'rg', 'sort', 'tree'])
// `{` and `}` because brace expansion would assemble a banned flag after the check, as in `sort {--output=x,f}`.
const FORBIDDEN = new Set([';', '&', '<', '>', '`', '\n', '\r', '$', '(', ')', '{', '}'])
const GLOB = new Set(['*', '?', '['])
const CHAR_NAMES: Readonly<Record<string, string>> = { '`': 'a backtick', '\n': 'a newline', '\r': 'a carriage return' }

function describeChar(char: string): string {
  return CHAR_NAMES[char] ?? `\`${char}\``
}

interface Word {
  readonly text: string
  readonly globbed: boolean
}

interface Tokens {
  readonly segments: Word[][]
  readonly problem?: string
}

class Tokenizer {
  readonly segments: Word[][] = [[]]
  private text = ''
  private started: boolean = false
  private globbed: boolean = false

  flush(): void {
    if (this.started) this.segments.at(-1)?.push({ text: this.text, globbed: this.globbed })
    this.text = ''
    this.started = false
    this.globbed = false
  }

  add(char: string, glob = false): void {
    this.text += char
    this.started = true
    this.globbed ||= glob
  }

  begin(): void {
    this.started = true
  }

  pipe(): void {
    this.flush()
    this.segments.push([])
  }
}

function quoted(command: string, start: number, quote: string, tokens: Tokenizer): number | string {
  tokens.begin()
  for (let i = start; i < command.length; i += 1) {
    const char = command.charAt(i)
    if (char === quote) return i
    if (quote === '"' && (char === '$' || char === '`')) return 'expansion inside double quotes'
    if (quote === '"' && char === '\\') {
      i += 1
      tokens.add(command.charAt(i))
    } else tokens.add(char)
  }
  return 'an unterminated quote'
}

/** Splits a command into pipeline segments of words, refusing any shell feature beyond quoting and `|`. */
export function tokenize(command: string): Tokens {
  const tokens = new Tokenizer()
  for (let i = 0; i < command.length; i += 1) {
    const char = command.charAt(i)
    if (char === ' ' || char === '\t') tokens.flush()
    else if (char === '|') {
      if (command.charAt(i + 1) === '|') return { segments: [], problem: '`||`' }
      tokens.pipe()
    } else if (FORBIDDEN.has(char)) return { segments: [], problem: describeChar(char) }
    else if (char === '\\') {
      i += 1
      tokens.add(command.charAt(i))
    } else if (char === "'" || char === '"') {
      const end = quoted(command, i + 1, char, tokens)
      if (typeof end === 'string') return { segments: [], problem: end }
      i = end
    } else tokens.add(char, GLOB.has(char))
  }
  tokens.flush()
  return { segments: tokens.segments }
}

function gitProblem(args: readonly Word[]): string | undefined {
  let i = 0
  while (args[i]?.text === '--no-pager' || args[i]?.text === '-C') i += args[i]?.text === '-C' ? 2 : 1
  const sub = args[i]?.text
  if (sub === undefined) return 'git needs a read-only subcommand'
  if (!GIT_READ.has(sub)) return `git ${sub} is not a read-only git command`
  return undefined
}

function segmentProblem(words: readonly Word[]): string | undefined {
  const [head, ...args] = words
  if (head === undefined) return 'an empty pipeline segment'
  const command = head.text
  if (!SAFE_COMMANDS.has(command)) return `\`${command}\` is not on the read-only command list`
  const banned = BANNED[command]
  const bad = banned ? args.find((a) => isBanned(banned, a.text)) : undefined
  if (bad) return `\`${command} ${bad.text}\` can write files or run programs`
  if (GLOB_SENSITIVE.has(command) && args.some((a) => a.globbed)) return `quote glob patterns passed to ${command}`
  return command === 'git' ? gitProblem(args) : undefined
}

/** Returns why a bash command is refused, or undefined when it is read-only. */
export function readonlyCommandProblem(command: string): string | undefined {
  // A backslash-newline joins lines in bash even inside double quotes, so any line break is refused outright.
  const lineBreak = command.match(/[\r\n]/)?.[0]
  if (lineBreak) return `the command uses ${describeChar(lineBreak)}`
  const { segments, problem } = tokenize(command)
  if (problem) return `the command uses ${problem}`
  for (const words of segments) {
    const found = segmentProblem(words)
    if (found) return found
  }
  return undefined
}

export function registerReadonlyGate(pi: ExtensionAPI): void {
  pi.on('tool_call', (event) => {
    if (!READONLY_TOOL_SET.has(event.toolName)) {
      return { block: true, reason: `Read-only task: ${event.toolName} is not available.` }
    }
    if (!isToolCallEventType('bash', event)) return undefined
    const problem = readonlyCommandProblem(event.input.command)
    if (!problem) return undefined
    const allowed = [...SAFE_COMMANDS].join(', ')
    return {
      block: true,
      reason: `Read-only task: ${problem}. Run one read-only pipeline (${allowed}; git ${[...GIT_READ].join('/')}), use \`git -C <dir>\` instead of \`cd\`, and single-quote patterns.`
    }
  })
}
