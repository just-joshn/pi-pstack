import { isAbsolute } from 'node:path'

import { isRecord } from './validation.ts'

export const REMOTE_PROTOCOL = 1
export const RECEIPT_TYPE = 'pstack_remote_receipt'
export const PROBE_TYPE = 'pstack_remote_probe'
export const REMOTE_CONFIG_FILE = 'remote-workers.json'
export const DEFAULT_REMOTE_TIMEOUT_MS = 1_800_000
const MIN_REMOTE_TIMEOUT_MS = 1000
const MAX_REMOTE_TIMEOUT_MS = 14_400_000
/** One argument may not exceed 128 KiB on Linux, and the runner passes the prompt as one argument. */
export const MAX_REMOTE_PROMPT_BYTES = 120_000
const MAX_TARGETS = 16
const MAX_EXEC_ARGS = 16
const MAX_PASS_ENV = 16
const MAX_PORT = 65_535
const STRICT_SSH_OPTIONS = [
  'batchmode=yes',
  'stricthostkeychecking=yes',
  'clearallforwardings=yes',
  'forwardagent=no',
  'forwardx11=no',
  'permitlocalcommand=no',
  'connecttimeout=15',
  'serveraliveinterval=10'
]

export const isolations = ['machine', 'vm', 'container', 'shared'] as const
export type Isolation = (typeof isolations)[number]

export type RemoteTransport =
  | {
      type: 'ssh'
      executable: string
      host: string
      user?: string
      port?: number
      /** Absolute path of the runner on the remote host. It becomes the remote command, so it is shell-inert. */
      runner: string
    }
  | { type: 'exec'; command: readonly [string, ...string[]] }

export interface RemoteTarget {
  name: string
  transport: RemoteTransport
  /** The one repository the runner may fetch for this target. */
  repo: string
  environment: { id: string; isolation: Isolation; description?: string }
  timeoutMs: number
  /** Parent environment variables, beyond the base set, that reach the transport process. */
  passEnv: readonly string[]
}
export type RemoteConfig = ReadonlyMap<string, RemoteTarget>

const NAME = /^[a-z0-9][a-z0-9-]{0,31}$/
const HOST = /^[A-Za-z0-9][A-Za-z0-9.-]{0,252}$/
const USER = /^[A-Za-z_][A-Za-z0-9_.-]{0,31}$/
const RUNNER = /^\/[A-Za-z0-9._/+-]{1,255}$/
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/
const SHA = /^[0-9a-f]{40}$/
const MAX_TEXT = 512
const BASE_ENV = ['PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TMPDIR', 'TZ'] as const

function reject(label: string, message: string): never {
  throw new Error(`Remote worker configuration: ${label} ${message}`)
}

function exactKeys(value: Record<string, unknown>, allowed: readonly string[], label: string) {
  const unknown = Object.keys(value).filter((key) => !allowed.includes(key))
  if (unknown.length) reject(label, `has unknown ${unknown.length === 1 ? 'key' : 'keys'}: ${unknown.join(', ')}`)
}

function record(value: unknown, label: string) {
  return isRecord(value) ? value : reject(label, 'must be an object')
}

function text(value: unknown, label: string, pattern: RegExp, hint: string) {
  return typeof value === 'string' && pattern.test(value) ? value : reject(label, `must be ${hint}`)
}

function parseSsh(value: Record<string, unknown>, label: string): RemoteTransport {
  exactKeys(value, ['type', 'host', 'user', 'port', 'runner', 'executable'], label)
  const { user, port, executable } = value
  if (port !== undefined && !(Number.isInteger(port) && Number(port) >= 1 && Number(port) <= MAX_PORT))
    reject(`${label}.port`, 'must be an integer from 1 to 65535')
  if (executable !== undefined && !(typeof executable === 'string' && isAbsolute(executable)))
    reject(`${label}.executable`, 'must be an absolute path; omit it to find ssh on PATH')
  return {
    type: 'ssh',
    executable: typeof executable === 'string' ? executable : 'ssh',
    host: text(value.host, `${label}.host`, HOST, 'a host name or an ssh config alias that does not start with "-"'),
    ...(user !== undefined && { user: text(user, `${label}.user`, USER, 'a plain user name') }),
    ...(typeof port === 'number' && { port }),
    runner: text(value.runner, `${label}.runner`, RUNNER, 'an absolute path of letters, digits and ._/+-')
  }
}

function parseExec(value: Record<string, unknown>, label: string): RemoteTransport {
  exactKeys(value, ['type', 'command'], label)
  const { command } = value
  const valid =
    Array.isArray(command) &&
    command.length >= 1 &&
    command.length <= MAX_EXEC_ARGS &&
    command.every(
      (part) => typeof part === 'string' && part.length > 0 && part.length <= MAX_TEXT && !part.includes('\0')
    )
  if (!valid) reject(`${label}.command`, `must be 1 to ${MAX_EXEC_ARGS} non-empty strings`)
  const [executable, ...rest] = command.map(String)
  if (!executable || !isAbsolute(executable)) reject(`${label}.command[0]`, 'must be an absolute executable path')
  return { type: 'exec', command: [executable, ...rest] }
}

function parseTransport(value: unknown, label: string) {
  const transport = record(value, label)
  if (transport.type === 'ssh') return parseSsh(transport, label)
  if (transport.type === 'exec') return parseExec(transport, label)
  return reject(`${label}.type`, 'must be "ssh" or "exec"')
}

function parseEnvironment(value: unknown, label: string): RemoteTarget['environment'] {
  const environment = record(value, label)
  exactKeys(environment, ['id', 'isolation', 'description'], label)
  const { isolation, description } = environment
  if (!isolations.some((known) => known === isolation))
    reject(`${label}.isolation`, `must be one of ${isolations.join(', ')}; use "shared" when the host runs other work`)
  if (description !== undefined && !(typeof description === 'string' && description.length <= MAX_TEXT))
    reject(`${label}.description`, `must be text of at most ${MAX_TEXT} characters`)
  return {
    id: text(environment.id, `${label}.id`, NAME, 'a lowercase name of letters, digits and hyphens'),
    isolation: isolations.find((known) => known === isolation) ?? 'shared',
    ...(typeof description === 'string' && { description })
  }
}

function parsePassEnv(value: unknown, label: string) {
  if (value === undefined) return []
  const valid = Array.isArray(value) && value.length <= MAX_PASS_ENV
  if (!valid) reject(label, `must be a list of at most ${MAX_PASS_ENV} variable names`)
  return value.map((name) => text(name, label, ENV_NAME, 'a variable name'))
}

function parseTimeout(value: unknown, label: string) {
  if (value === undefined) return DEFAULT_REMOTE_TIMEOUT_MS
  const valid =
    Number.isInteger(value) && Number(value) >= MIN_REMOTE_TIMEOUT_MS && Number(value) <= MAX_REMOTE_TIMEOUT_MS
  return valid
    ? Number(value)
    : reject(label, `must be an integer from ${MIN_REMOTE_TIMEOUT_MS} to ${MAX_REMOTE_TIMEOUT_MS}`)
}

function parseTarget(name: string, value: unknown): RemoteTarget {
  const label = `targets.${name}`
  const target = record(value, label)
  exactKeys(target, ['transport', 'repo', 'environment', 'timeoutMs', 'passEnv'], label)
  const repo = target.repo
  if (typeof repo !== 'string' || normalizeRepo(repo) === undefined)
    reject(`${label}.repo`, 'must be the repository URL the remote host fetches')
  return {
    name,
    transport: parseTransport(target.transport, `${label}.transport`),
    repo,
    environment: parseEnvironment(target.environment, `${label}.environment`),
    timeoutMs: parseTimeout(target.timeoutMs, `${label}.timeoutMs`),
    passEnv: parsePassEnv(target.passEnv, `${label}.passEnv`)
  }
}

/** Parses the operator's configuration. Every unknown key is an error, so a typo cannot silently weaken a target. */
export function parseRemoteConfig(value: unknown): RemoteConfig {
  const config = record(value, 'the file')
  exactKeys(config, ['version', 'targets'], 'the file')
  if (config.version !== 1) reject('version', 'must be 1')
  const targets = Object.entries(record(config.targets, 'targets'))
  if (!targets.length || targets.length > MAX_TARGETS) reject('targets', `must hold 1 to ${MAX_TARGETS} targets`)
  return new Map(
    targets.map(([name, target]) => {
      if (!NAME.test(name)) reject(`targets.${name}`, 'has a name that is not lowercase letters, digits and hyphens')
      return [name, parseTarget(name, target)]
    })
  )
}

/**
 * Reduces a repository URL to host and path so an ssh, https or path spelling of one repository compare equal.
 * Returns undefined for anything that is not an attributable repository.
 */
export function normalizeRepo(url: string): string | undefined {
  const value = url.trim().replaceAll('\\', '/')
  if (!value || value.startsWith('-') || /[\s\0]/.test(value)) return undefined
  if (isAbsolute(value)) return `file:${trimRepoPath(value)}`
  const fileUrl = /^file:\/\/(\/.+)$/i.exec(value)
  if (fileUrl?.[1]) return `file:${trimRepoPath(fileUrl[1])}`
  const standard = /^[a-z][a-z0-9+.-]*:\/\/(?:[^/@]+@)?([^/:]+)(?::\d+)?\/(.+)$/i.exec(value)
  const scp = /^(?:[^/@:]+@)?([^/:]+):(?![:/])(.+)$/.exec(value)
  const [, host, path] = standard ?? scp ?? []
  return host && path ? `${host.toLowerCase()}/${trimRepoPath(path)}` : undefined
}
const trimRepoPath = (path: string) =>
  path
    .replace(/\/+$/, '')
    .replace(/\.git$/, '')
    .replace(/^\/+/, '')

export function targetKind(target: RemoteTarget) {
  return target.transport.type === 'ssh' ? `ssh ${target.transport.host}` : `exec ${target.transport.command[0]}`
}

/** The argv that reaches the remote runner. The request itself travels on stdin, never in an argument. */
export function transportCommand(target: RemoteTarget, mode: 'run' | 'probe') {
  const { transport } = target
  const suffix = mode === 'probe' ? ['--probe'] : []
  if (transport.type === 'exec') {
    const [bin, ...args] = transport.command
    return { bin, args: [...args, ...suffix] }
  }
  return {
    bin: transport.executable,
    args: [
      '-T',
      ...STRICT_SSH_OPTIONS.flatMap((option) => ['-o', option]),
      ...(transport.port === undefined ? [] : ['-p', String(transport.port)]),
      ...(transport.user === undefined ? [] : ['-l', transport.user]),
      '--',
      transport.host,
      [transport.runner, ...suffix].join(' ')
    ]
  }
}

/** The transport process gets a short allowlist, not this process's environment, so no credential leaks by default. */
export function transportEnv(target: RemoteTarget, parent: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(
    [...BASE_ENV, ...target.passEnv].flatMap((name) => {
      const value = parent[name]
      return value === undefined ? [] : [[name, value]]
    })
  )
}

/**
 * Stated in every receipt and status report. The runner's answers are self-reported and prove neither place nor
 * isolation. A runner that reports this machine's own host name contradicts a declared machine or VM boundary.
 */
export function isolationNote(isolation: Isolation, onLocalHost = false) {
  const declaredMachine = isolation === 'machine' || isolation === 'vm'
  return {
    declared: isolation,
    machineIsolation: declaredMachine && !onLocalHost,
    verifiedByPstack: false,
    onLocalHost,
    note: isolationText(declaredMachine, onLocalHost)
  }
}

function isolationText(declaredMachine: boolean, onLocalHost: boolean) {
  if (declaredMachine && onLocalHost)
    return "The runner reported this machine's own host name, so the declared isolation did not hold: this run was not on a separate machine."
  if (declaredMachine)
    return "Isolation is the operator's declaration. pstack cannot verify the host boundary, and the runner's receipt is self-reported."
  return 'This target is not declared as a machine- or VM-isolated host. Its workers are not equivalent to isolated cloud workers; do not present them as such.'
}

export interface RemoteRunRequest {
  v: typeof REMOTE_PROTOCOL
  type: 'run'
  id: string
  repo: string
  sha: string
  model: string
  thinking: string
  readOnly: true
  prompt: string
  timeoutMs: number
}

export interface RemoteReceipt {
  id: string
  repo: string
  sha: string
  head: string
  node: string
  platform: string
  arch: string
  host: string
}

type Checked<T> = { ok: true; value: T } | { ok: false; reason: string }

const stringFields = ['id', 'repo', 'sha', 'head', 'node', 'platform', 'arch', 'host'] as const

/** Accepts a receipt only when it names this exact worker, repository and commit, and the checkout reached that commit. */
export function checkReceipt(
  event: Record<string, unknown>,
  expected: Pick<RemoteReceipt, 'id' | 'repo' | 'sha'>
): Checked<RemoteReceipt> {
  const fields = Object.fromEntries(stringFields.map((key) => [key, event[key]]))
  const complete = (candidate: Record<string, unknown>): candidate is Record<(typeof stringFields)[number], string> =>
    stringFields.every((key) => typeof candidate[key] === 'string')
  if (event.v !== REMOTE_PROTOCOL || !complete(fields))
    return { ok: false, reason: 'remote runner sent a malformed receipt' }
  if (fields.id !== expected.id) return { ok: false, reason: 'remote receipt names a different worker' }
  if (fields.repo !== expected.repo) return { ok: false, reason: 'remote receipt names a different repository' }
  if (fields.sha !== expected.sha || fields.head !== expected.sha)
    return { ok: false, reason: `remote checkout is at ${fields.head}, not the dispatched ${expected.sha}` }
  return { ok: true, value: fields }
}

/** Gates a record stream: the receipt must come first, and nothing from an unverified checkout is accepted. */
export function receiptGate(expected: Pick<RemoteReceipt, 'id' | 'repo' | 'sha'>) {
  let receipt: RemoteReceipt | undefined
  return {
    onRecord(event: Record<string, unknown>): string | undefined {
      if (event.type !== RECEIPT_TYPE)
        return receipt ? undefined : 'remote runner sent output before its checkout receipt'
      if (receipt) return 'remote runner sent a second receipt'
      const checked = checkReceipt(event, expected)
      if (!checked.ok) return checked.reason
      receipt = checked.value
      return undefined
    },
    receipt: () => receipt
  }
}

export interface ProbeCheck {
  name: string
  ok: boolean
  detail: string
}

const probeString = (event: Record<string, unknown>, key: string) =>
  typeof event[key] === 'string' && event[key] !== '' ? event[key] : undefined

/** Turns a probe record into readiness checks. Ready means every check passed, not that the host is isolated. */
export function checkProbe(event: Record<string, unknown>, target: RemoteTarget, localHost: string) {
  const allowed = Array.isArray(event.allowedRepos) ? event.allowedRepos.map(String) : []
  const maxRuntime = typeof event.maxRuntimeMs === 'number' ? event.maxRuntimeMs : 0
  const checks: ProbeCheck[] = [
    { name: 'protocol', ok: event.v === REMOTE_PROTOCOL, detail: `runner speaks protocol ${String(event.v)}` },
    { name: 'repository', ok: allowed.includes(target.repo), detail: `runner allows ${allowed.length} repositories` },
    { name: 'git', ok: probeString(event, 'git') !== undefined, detail: probeString(event, 'git') ?? 'git not found' },
    { name: 'pi', ok: probeString(event, 'pi') !== undefined, detail: probeString(event, 'pi') ?? 'pi not found' },
    {
      name: 'runtime limit',
      ok: maxRuntime >= target.timeoutMs,
      detail: `runner allows ${maxRuntime} ms; the target asks for ${target.timeoutMs} ms`
    }
  ]
  if (isolationNote(target.environment.isolation).machineIsolation)
    checks.push({
      name: 'separate host',
      ok: probeString(event, 'host') !== localHost,
      detail: `runner reports host ${probeString(event, 'host') ?? 'unknown'}; this machine is ${localHost}`
    })
  return { ready: checks.every((check) => check.ok), checks }
}

export const isCommit = (value: string) => SHA.test(value)
