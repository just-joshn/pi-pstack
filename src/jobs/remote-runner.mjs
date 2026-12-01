/// <reference types="node" />
import { execFile, spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { arch, hostname, platform, tmpdir } from 'node:os'
import { extname, isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'

export const PROTOCOL = 1
const MAX_REQUEST_CHARS = 2_097_152
const DEFAULT_MAX_RUNTIME_MS = 14_400_000
const MAX_PROMPT_BYTES = 120_000
const MIN_RUNTIME_MS = 1000
const TERM_GRACE_MS = 2000
const GIT_TIMEOUT_MS = 600_000
const GIT_BUFFER = 1_048_576
const EXIT_FAILED = 1
const EXIT_REJECTED = 2
const EXIT_TIMEOUT = 124
const EXIT_STOPPED = 143
const THINKING = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh']
const ID = /^[a-z0-9][a-z0-9-]{0,63}$/
const COMMIT = /^[0-9a-f]{40}$/
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/
const READ_TOOLS = 'read,grep,find,ls'
const ISOLATION_FLAGS = [
  '--no-approve',
  '--no-extensions',
  '--no-skills',
  '--no-prompt-templates',
  '--no-themes',
  '--no-mcp'
]
const execFileAsync = promisify(execFile)

/** @typedef {{ id: string, repo: string, sha: string, model: string, thinking: string, prompt: string, timeoutMs: number }} Request */
/** @typedef {{ stdin: NodeJS.ReadableStream & { destroy?: () => void }, stdout: { write: (chunk: string | Uint8Array) => unknown }, stderr: { write: (chunk: string | Uint8Array) => unknown }, env: NodeJS.ProcessEnv, signal?: AbortSignal | undefined }} Io */

/** @param {unknown} value @returns {value is Record<string, unknown>} */
const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * The Pi command for this host. A script path is run by node, as local workers do, so a Pi checkout works too.
 *
 * @param {NodeJS.ProcessEnv} env
 * @param {string[]} args
 * @returns {[string, string[]]}
 */
function piCommand(env, args) {
  const bin = env.PSTACK_REMOTE_PI_BIN || 'pi'
  const script = isAbsolute(bin) && /^(?:\.cjs|\.mjs|\.js)$/i.test(extname(bin))
  return script ? [process.execPath, ['--', bin, ...args]] : [bin, args]
}

/** @param {NodeJS.ProcessEnv} env */
const allowedRepos = (env) => (env.PSTACK_REMOTE_ALLOWED_REPOS ?? '').split(/\s+/).filter(Boolean)
/** @param {NodeJS.ProcessEnv} env */
const maxRuntimeMs = (env) => Number(env.PSTACK_REMOTE_MAX_RUNTIME_MS) || DEFAULT_MAX_RUNTIME_MS

/**
 * Validates a run request and refuses anything this host was not provisioned for.
 *
 * @param {unknown} value parsed request
 * @param {NodeJS.ProcessEnv} env this host's provisioning
 * @returns {Request}
 */
export function validateRequest(value, env) {
  if (!isRecord(value) || value.v !== PROTOCOL || value.type !== 'run') throw new Error('unsupported request')
  const { id, repo, sha, model, thinking, prompt, timeoutMs } = value
  if (!allowedRepos(env).length) throw new Error('this host is not provisioned: PSTACK_REMOTE_ALLOWED_REPOS is empty')
  if (typeof repo !== 'string' || !allowedRepos(env).includes(repo))
    throw new Error('repository is not allowed on this host')
  if (value.readOnly !== true) throw new Error('this runner serves read-only workers only')
  if (value.shell !== undefined && value.shell !== false) throw new Error('the remote runner does not allow a shell')
  if (typeof id !== 'string' || !ID.test(id)) throw new Error('invalid worker id')
  if (typeof sha !== 'string' || !COMMIT.test(sha)) throw new Error('invalid commit id')
  if (typeof model !== 'string' || !MODEL.test(model)) throw new Error('invalid model')
  if (typeof thinking !== 'string' || !THINKING.includes(thinking)) throw new Error('invalid thinking level')
  if (typeof prompt !== 'string' || !prompt || Buffer.byteLength(prompt) > MAX_PROMPT_BYTES)
    throw new Error(`prompt must be 1 to ${MAX_PROMPT_BYTES} bytes`)
  const limit = maxRuntimeMs(env)
  if (!Number.isInteger(timeoutMs) || Number(timeoutMs) < MIN_RUNTIME_MS || Number(timeoutMs) > limit)
    throw new Error(`timeout is outside this host's limit of ${limit} ms`)
  return { id, repo, sha, model, thinking, prompt, timeoutMs: Number(timeoutMs) }
}

/**
 * The Pi command line for a read-only worker. It matches the local worker's isolation and tool list.
 *
 * @param {Request} request
 * @param {string} sessionDir
 */
export function piArguments(request, sessionDir) {
  return [
    '--mode',
    'json',
    ...ISOLATION_FLAGS,
    '--tools',
    READ_TOOLS,
    '--session-dir',
    sessionDir,
    '--session-id',
    request.id,
    '--model',
    request.model,
    '--thinking',
    request.thinking,
    '--',
    request.prompt
  ]
}

/**
 * Reads the first line of stdin. Anything after it is ignored.
 *
 * @param {NodeJS.ReadableStream} stdin
 * @returns {Promise<string>}
 */
function readRequestLine(stdin) {
  return new Promise((resolve, reject) => {
    let buffer = ''
    const stop = () => {
      stdin.off('data', onData)
      stdin.off('end', onEnd)
    }
    /** @param {string | Buffer} chunk */
    const onData = (chunk) => {
      buffer += String(chunk)
      const newline = buffer.indexOf('\n')
      if (newline !== -1) {
        stop()
        resolve(buffer.slice(0, newline))
      } else if (buffer.length > MAX_REQUEST_CHARS) {
        stop()
        reject(new Error('request is too large'))
      }
    }
    const onEnd = () => {
      stop()
      reject(new Error('stdin closed before a request arrived'))
    }
    stdin.setEncoding('utf8')
    stdin.on('data', onData)
    stdin.on('end', onEnd)
  })
}

/**
 * @param {string[]} args
 * @param {{ cwd?: string, env: NodeJS.ProcessEnv, signal?: AbortSignal | undefined }} options
 */
async function git(args, { cwd, env, signal }) {
  const protocols = Object.fromEntries([
    ['GIT_TERMINAL_PROMPT', '0'],
    ['GIT_ALLOW_PROTOCOL', 'ssh:https:file']
  ])
  const { stdout } = await execFileAsync('git', args, {
    ...(cwd !== undefined && { cwd }),
    env: { ...env, ...protocols },
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: GIT_BUFFER,
    ...(signal && { signal })
  })
  return stdout.trim()
}

/**
 * Fetches exactly one commit into an empty repository and returns the commit the checkout is at.
 *
 * @param {Request} request
 * @param {string} dir
 * @param {Io} io
 * @param {AbortSignal} signal
 */
async function checkout(request, dir, io, signal) {
  const options = { env: io.env, signal }
  await git(['init', '--quiet', dir], options)
  const at = { ...options, cwd: dir }
  await git(['fetch', '--quiet', '--no-tags', '--', request.repo, request.sha], at)
  await git(['checkout', '--quiet', '--detach', request.sha], at)
  return git(['rev-parse', 'HEAD'], at)
}

/** @param {import('node:child_process').ChildProcess} child @param {NodeJS.Signals} signal */
function signalGroup(child, signal) {
  try {
    if (platform() !== 'win32' && child.pid) process.kill(-child.pid, signal)
    else child.kill(signal)
  } catch {
    // The worker already exited.
  }
}

/**
 * Runs Pi, forwards its records, and bounds its lifetime by the request timeout and by the parent's presence.
 *
 * @param {Request} request
 * @param {{ repoDir: string, sessionDir: string }} dirs
 * @param {Io} io
 * @param {AbortSignal} stop aborts on a lost parent or a signal
 */
function runPi(request, dirs, io, stop) {
  if (stop.aborted) return Promise.resolve(EXIT_STOPPED)
  return new Promise((resolve) => {
    const child = spawn(...piCommand(io.env, piArguments(request, dirs.sessionDir)), {
      cwd: dirs.repoDir,
      env: io.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: platform() !== 'win32'
    })
    /** @type {number | undefined} */
    let ending
    let settled = false
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let kill
    /** @param {number} code */
    const finish = (code) => {
      if (settled) return
      settled = true
      clearTimeout(deadline)
      clearTimeout(kill)
      stop.removeEventListener('abort', lost)
      resolve(code)
    }
    /** @param {number} code */
    const end = (code) => {
      if (ending !== undefined) return
      ending = code
      signalGroup(child, 'SIGTERM')
      kill = setTimeout(() => signalGroup(child, 'SIGKILL'), TERM_GRACE_MS)
    }
    const deadline = setTimeout(() => end(EXIT_TIMEOUT), request.timeoutMs)
    const lost = () => end(EXIT_STOPPED)
    stop.addEventListener('abort', lost, { once: true })
    child.stdout.on('data', (chunk) => io.stdout.write(chunk))
    child.stderr.on('data', (chunk) => io.stderr.write(chunk))
    child.once('error', () => {
      io.stderr.write('pstack-remote-runner: could not start Pi\n')
      finish(EXIT_FAILED)
    })
    child.once('close', (code) => finish(ending ?? code ?? EXIT_FAILED))
  })
}

/**
 * @param {Request} request
 * @param {Io} io
 * @param {AbortSignal} stop
 */
async function serveRun(request, io, stop) {
  const workdir = await mkdtemp(join(io.env.PSTACK_REMOTE_WORK_ROOT || tmpdir(), 'pstack-remote-'))
  try {
    const repoDir = join(workdir, 'repo')
    const head = await checkout(request, repoDir, io, stop)
    const { id, repo, sha } = request
    // The receipt precedes every Pi record, so the parent never accepts output from an unverified checkout.
    const receipt = { type: 'pstack_remote_receipt', v: PROTOCOL, id, repo, sha, head }
    io.stdout.write(
      `${JSON.stringify({ ...receipt, node: process.version, platform: platform(), arch: arch(), host: hostname() })}\n`
    )
    return await runPi(request, { repoDir, sessionDir: join(workdir, 'session') }, io, stop)
  } finally {
    if (io.env.PSTACK_REMOTE_RETAIN !== '1') await rm(workdir, { recursive: true, force: true })
  }
}

/** @param {string} bin @param {string[]} args @param {NodeJS.ProcessEnv} env */
const version = (bin, args, env) =>
  execFileAsync(bin, args, { env, timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_BUFFER }).then(
    ({ stdout }) => stdout.trim().split('\n')[0] || null,
    () => null
  )

/**
 * Answers a readiness probe: what this host provides, with nothing secret.
 *
 * @param {Io} io
 */
export async function probe(io) {
  const { env } = io
  const [gitVersion, piVersion] = await Promise.all([
    version('git', ['--version'], env),
    version(...piCommand(env, ['--version']), env)
  ])
  const record = {
    type: 'pstack_remote_probe',
    v: PROTOCOL,
    git: gitVersion,
    pi: piVersion,
    node: process.version,
    platform: platform(),
    arch: arch(),
    host: hostname(),
    allowedRepos: allowedRepos(env),
    maxRuntimeMs: maxRuntimeMs(env)
  }
  io.stdout.write(`${JSON.stringify(record)}\n`)
  return 0
}

/**
 * Serves one run request from stdin. Returns the process exit code.
 *
 * @param {Io} io
 */
export async function serve(io) {
  const gone = new AbortController()
  if (io.signal?.aborted) gone.abort()
  else io.signal?.addEventListener('abort', () => gone.abort(), { once: true })
  try {
    const line = await readRequestLine(io.stdin)
    const request = validateRequest(JSON.parse(line), io.env)
    // From here, end of input means the parent is gone and the worker must stop.
    io.stdin.once('end', () => gone.abort())
    io.stdin.once('close', () => gone.abort())
    io.stdin.resume()
    return await serveRun(request, io, gone.signal)
  } catch (error) {
    io.stderr.write(`pstack-remote-runner: ${error instanceof Error ? error.message : String(error)}\n`)
    return gone.signal.aborted ? EXIT_STOPPED : EXIT_REJECTED
  }
}

/** @param {string[]} argv arguments after the script path */
export async function main(argv) {
  const stop = new AbortController()
  for (const name of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.once(name, () => stop.abort())
  // A parent that vanished mid-write must stop the worker, not crash the runner and strand it.
  for (const stream of [process.stdout, process.stderr]) stream.on('error', () => stop.abort())
  const io = {
    stdin: process.stdin,
    stdout: process.stdout,
    stderr: process.stderr,
    env: process.env,
    signal: stop.signal
  }
  const [flag, ...rest] = argv
  if (flag === '--probe' && !rest.length) return probe(io)
  if (flag !== undefined) {
    process.stderr.write('Usage: remote-runner.mjs [--probe]  (a run request arrives as one JSON line on stdin)\n')
    return EXIT_REJECTED
  }
  return serve(io)
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2))
  process.stdin.destroy()
}
