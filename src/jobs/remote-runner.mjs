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
/** @typedef {{ stdin: NodeJS.ReadableStream, stdout: NodeJS.WritableStream, stderr: NodeJS.WritableStream, env: NodeJS.ProcessEnv, signal?: AbortSignal | undefined }} Io */

/** @param {unknown} value @returns {value is Record<string, unknown>} */
const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)

/**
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
const maxRuntimeMs = (env) => {
  const value = Number(env.PSTACK_REMOTE_MAX_RUNTIME_MS)
  return Number.isFinite(value) && value >= MIN_RUNTIME_MS ? Math.floor(value) : DEFAULT_MAX_RUNTIME_MS
}

/**
 * @param {unknown} value
 * @param {NodeJS.ProcessEnv} env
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
 * @param {NodeJS.ReadableStream} stdin
 * @param {AbortSignal} signal
 * @returns {Promise<string>}
 */
function readRequestLine(stdin, signal) {
  if (signal.aborted) return Promise.reject(new Error('aborted before a request arrived'))
  return new Promise((resolve, reject) => {
    let buffer = ''
    const stop = () => {
      stdin.off('data', onData)
      stdin.off('end', onEnd)
      stdin.off('close', onEnd)
      stdin.off('error', onError)
      signal.removeEventListener('abort', onAbort)
    }
    /** @param {string | Buffer} chunk */
    const onData = (chunk) => {
      buffer += String(chunk)
      const newline = buffer.indexOf('\n')
      if (newline > MAX_REQUEST_CHARS || (newline === -1 && buffer.length > MAX_REQUEST_CHARS)) {
        stop()
        reject(new Error('request is too large'))
      } else if (newline !== -1) {
        stop()
        resolve(buffer.slice(0, newline))
      }
    }
    const onEnd = () => {
      stop()
      reject(new Error('stdin closed before a request arrived'))
    }
    /** @param {Error} error */
    const onError = (error) => {
      stop()
      reject(error)
    }
    const onAbort = () => {
      stop()
      reject(new Error('aborted before a request arrived'))
    }
    stdin.setEncoding('utf8')
    stdin.on('data', onData)
    stdin.on('end', onEnd)
    stdin.on('close', onEnd)
    stdin.on('error', onError)
    signal.addEventListener('abort', onAbort, { once: true })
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

const IGNORED_SIGNAL_ERRORS = new Set(['ESRCH', 'EPERM'])

/**
 * @param {import('node:child_process').ChildProcess} child
 * @param {NodeJS.Signals} signal
 * @param {Io['stderr']} stderr
 */
function signalGroup(child, signal, stderr) {
  try {
    if (platform() !== 'win32' && child.pid) process.kill(-child.pid, signal)
    else child.kill(signal)
  } catch (error) {
    if (!isRecord(error) || !IGNORED_SIGNAL_ERRORS.has(String(error.code)))
      stderr.write(`remote runner could not signal worker: ${String(error)}\n`)
  }
}

/**
 * @param {Request} request
 * @param {{ repoDir: string, sessionDir: string }} dirs
 * @param {Io} io
 * @param {AbortSignal} stop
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
    const outputs = [io.stdout, io.stderr]
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let kill
    /** @param {number} code */
    const finish = (code) => {
      if (settled) return
      settled = true
      clearTimeout(deadline)
      clearTimeout(kill)
      stop.removeEventListener('abort', lost)
      for (const output of outputs) {
        output.off('error', lost)
        output.off('close', lost)
      }
      resolve(code)
    }
    /** @param {number} code */
    const end = (code) => {
      if (ending !== undefined) return
      ending = code
      child.stdout.unpipe(io.stdout).resume()
      child.stderr.unpipe(io.stderr).resume()
      signalGroup(child, 'SIGTERM', io.stderr)
      kill = setTimeout(() => signalGroup(child, 'SIGKILL', io.stderr), TERM_GRACE_MS)
    }
    const deadline = setTimeout(() => end(EXIT_TIMEOUT), request.timeoutMs)
    const lost = () => end(EXIT_STOPPED)
    stop.addEventListener('abort', lost, { once: true })
    for (const output of outputs) {
      output.once('error', lost)
      output.once('close', lost)
    }
    child.stdout.pipe(io.stdout, { end: false })
    child.stderr.pipe(io.stderr, { end: false })
    child.once('error', () => {
      if (ending === undefined) io.stderr.write('pstack-remote-runner: could not start Pi\n')
      finish(ending ?? EXIT_FAILED)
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
 * @param {Io} io
 */
export async function serve(io) {
  const gone = new AbortController()
  const lost = () => gone.abort()
  if (io.signal?.aborted) lost()
  else io.signal?.addEventListener('abort', lost, { once: true })
  try {
    const line = await readRequestLine(io.stdin, gone.signal)
    const request = validateRequest(JSON.parse(line), io.env)
    io.stdin.once('end', lost)
    io.stdin.once('close', lost)
    io.stdin.once('error', lost)
    io.stdin.resume()
    return await serveRun(request, io, gone.signal)
  } catch (error) {
    io.stderr.write(`pstack-remote-runner: ${error instanceof Error ? error.message : String(error)}\n`)
    return gone.signal.aborted ? EXIT_STOPPED : EXIT_REJECTED
  } finally {
    io.signal?.removeEventListener('abort', lost)
    io.stdin.off('end', lost)
    io.stdin.off('close', lost)
    io.stdin.off('error', lost)
  }
}

/** @param {string[]} argv */
export async function main(argv) {
  const stop = new AbortController()
  for (const name of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.once(name, () => stop.abort())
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
