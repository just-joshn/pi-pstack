import { type ChildProcess, execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { type FileHandle, lstat, mkdir, open, readFile, realpath, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { finished } from 'node:stream/promises'
import { promisify } from 'node:util'

import { bennyRunEnv } from '../lib/jobs.ts'
import { mcpExtensions, mcpTools } from '../lib/mcp-access.ts'
import { aliases } from '../lib/models.ts'
import { piCommand } from '../lib/pi-command.ts'
import { packageRoot } from '../lib/resources.ts'
import { errorMessage, hasErrorCode, isRecord } from '../lib/validation.ts'
import { deleteRef, fetchBranch, projectSkills, withCleanup } from './job-check.ts'
import { type Job, isMcp, planRun, readEvent, readJob } from './job-input.ts'

const privateDirectoryMode = 0o700
const privateFileMode = 0o600
const stopGraceMs = 5000
const skillsTimeoutMs = 60_000
const gitCheckoutTimeoutMs = 120_000
const secretNames = new Set(['PSTACK_EVENT_SECRET', 'PSTACK_SLACK_TRIGGER_TOKEN'])
type SkillFiles = ReadonlyMap<string, string>
export type Announce = (message: Record<string, unknown>) => Promise<void>
export type Outcome = { status: string; code: number; error?: string }

export interface JobRun {
  readonly jobFile: string
  readonly eventFile: string | undefined
}
export interface JobRunDeps {
  readonly env?: NodeJS.ProcessEnv | undefined
  readonly announce?: Announce | undefined
  readonly out?: ((text: string) => void) | undefined
  readonly err?: ((text: string) => void) | undefined
  readonly signal?: AbortSignal | undefined
}
interface Runtime {
  readonly env: NodeJS.ProcessEnv
  readonly out: (text: string) => void
  readonly err: (text: string) => void
  readonly announce: Announce | undefined
  readonly signal: AbortSignal
}
interface Session extends Runtime {
  readonly job: Job
  readonly jobPath: string
  readonly dir: string
  readonly eventId: unknown
  readonly prompt: string
  readonly key: string
  readonly runDir: string
  readonly repository: string
  readonly cwd: string
  readonly log: string
  readonly errorLog: string
  readonly piBin: string
  readonly piEnv: NodeJS.ProcessEnv
  readonly args: string[]
}

const git = promisify(execFile)
const errorCode = (error: unknown) =>
  isRecord(error) && typeof error.code === 'string' ? error.code : errorMessage(error)
const notStarted = (error: string) => ({ status: 'not-started', code: 1, error })
const unableToStart = (reason: string) => notStarted(`Unable to start Pi (${reason}); check PSTACK_PI_BIN`)

function runtimeFor(deps: JobRunDeps): Runtime {
  return {
    env: deps.env ?? process.env,
    out: deps.out ?? ((text: string) => void process.stdout.write(text)),
    err: deps.err ?? ((text: string) => void process.stderr.write(text)),
    announce: deps.announce,
    signal: deps.signal ?? new AbortController().signal
  }
}

const closedIpcErrorCodes = new Set(['ERR_IPC_CHANNEL_CLOSED', 'ERR_IPC_DISCONNECTED', 'EPIPE', 'ECONNRESET'])
const isClosedIpcError = (error: unknown) =>
  isRecord(error) && typeof error.code === 'string' && closedIpcErrorCodes.has(error.code)

async function acknowledge(runtime: Runtime, message: Record<string, unknown>, runDir: string): Promise<void> {
  if (!runtime.announce) return
  try {
    await runtime.announce({ type: 'admitted', ...message })
  } catch (error) {
    if (isClosedIpcError(error)) return
    const detail = `Failed to announce admission for ${runDir}: ${errorMessage(error)}`
    runtime.err(`${detail}\n`)
    const failure = new Error(detail, { cause: error })
    if (isRecord(error) && typeof error.code === 'string') Object.assign(failure, { code: error.code })
    throw failure
  }
}

async function syncDirectory(path: string) {
  // Windows does not support opening a directory with Node's file handles.
  if (process.platform === 'win32') return
  const folder = await open(path, 'r')
  try {
    await folder.sync()
  } finally {
    await folder.close()
  }
}

async function claimedRunIsIncomplete(runDir: string) {
  try {
    const prior: unknown = JSON.parse(await readFile(join(runDir, 'result.json'), 'utf8'))
    return !isRecord(prior) || typeof prior.status !== 'string' || !Number.isInteger(prior.code)
  } catch (failure) {
    if (!(failure instanceof SyntaxError) && !hasErrorCode(failure, 'ENOENT')) throw failure
    return true
  }
}

async function reportClaimedRun(runtime: Runtime, runDir: string): Promise<Outcome> {
  const incomplete = await claimedRunIsIncomplete(runDir)
  await acknowledge(runtime, { incomplete, runDir }, runDir)
  runtime.err(`EEXIST: run already claimed${incomplete ? '; interrupted or unconfirmed' : ''}. Inspect ${runDir}\n`)
  return { status: 'existing', code: 1 }
}

async function claim(runtime: Runtime, runDir: string, dir: string) {
  try {
    await mkdir(runDir, { mode: privateDirectoryMode })
    return undefined
  } catch (error) {
    if (!hasErrorCode(error, 'EEXIST') || !(await lstat(runDir)).isDirectory()) throw error
    await syncDirectory(dir)
    return reportClaimedRun(runtime, runDir)
  }
}

async function admit(runtime: Runtime, runDir: string, eventId: unknown, dir: string) {
  const admission = await open(join(runDir, 'admission.json'), 'wx', privateFileMode)
  try {
    await admission.writeFile(JSON.stringify({ eventId, runDir }, null, 2))
    await admission.sync()
  } finally {
    await admission.close()
  }
  await syncDirectory(runDir)
  await syncDirectory(dir)
  await acknowledge(runtime, {}, runDir)
}

function sandboxEnv(env: NodeJS.ProcessEnv) {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !secretNames.has(name)))
}

type Opened =
  | { readonly kind: 'claimed'; readonly session: Session }
  | { readonly kind: 'existing'; readonly outcome: Outcome }

async function openSession(request: JobRun, runtime: Runtime): Promise<Opened> {
  const job = await readJob(request.jobFile)
  const event = await readEvent(job, request.eventFile, runtime.env.PSTACK_EVENT_SECRET)
  const benny = job.kind === 'custom' ? undefined : job.config
  const repository = await realpath(job.cwd)
  const jobPath = await realpath(request.jobFile)
  const dir = join(dirname(jobPath), 'runs')
  await mkdir(dir, { recursive: true, mode: privateDirectoryMode })
  const { prompt, key, eventId } = planRun(jobPath, job, event)
  const runDir = join(dir, key)
  if (runtime.signal.aborted) throw Error('Stopped before the run was claimed')
  const existing = await claim(runtime, runDir, dir)
  if (existing) return { kind: 'existing', outcome: existing }
  const cwd = benny ? join(runDir, 'checkout') : repository
  const piBin = runtime.env.PSTACK_PI_BIN ?? 'pi'
  const piEnv = sandboxEnv(runtime.env)
  if (benny) piEnv[bennyRunEnv] = '1'
  const tools = benny ? job.tools.filter((tool) => tool !== 'pstack_delegate') : job.tools
  const mcp = tools.some(isMcp)
  const args = [
    '--print',
    '--approve',
    '--no-extensions',
    ...(mcp ? mcpExtensions.flatMap((extension) => ['-e', extension]) : ['--no-mcp']),
    ...(benny ? [] : ['--skill', join(packageRoot, 'skills')]),
    '--tools',
    [...new Set([...tools, ...(mcp ? mcpTools : [])])].join(','),
    '--session-dir',
    runDir
  ]
  if (tools.some((tool) => tool.startsWith('pstack_'))) args.push('-e', join(packageRoot, 'extensions', 'pstack.ts'))
  if (job.model && !aliases.includes(job.model)) args.push('--model', job.model)
  if (job.thinking) args.push('--thinking', job.thinking)
  const session: Session = {
    ...runtime,
    job,
    jobPath,
    dir,
    eventId,
    prompt,
    key,
    runDir,
    repository,
    cwd,
    log: join(runDir, 'stdout.txt'),
    errorLog: join(runDir, 'stderr.txt'),
    piBin,
    piEnv,
    args
  }
  return { kind: 'claimed', session }
}

async function checkout(session: Session, branch: string) {
  const ref = `refs/pstack/runs/${session.key}`
  await fetchBranch(session.repository, branch, ref, session.signal)
  return withCleanup(
    async () => {
      const addWorktree = ['-C', session.repository, 'worktree', 'add', '--quiet', '--detach', session.cwd, ref]
      await git('git', addWorktree, {
        timeout: gitCheckoutTimeoutMs,
        signal: session.signal,
        killSignal: 'SIGKILL'
      })
    },
    async () => {
      try {
        await deleteRef(session.repository, ref)
        return []
      } catch (reason) {
        return [{ label: `ref deletion (${ref})`, reason }]
      }
    },
    'runtime checkout cleanup failed'
  )
}

/** Pi leaves skills marked disable-model-invocation out of the model's skill list. */
function listSkillFilesInSystemPrompt(session: Session, files: SkillFiles) {
  const listed = [...files].map(([skill, file]) => `- ${skill}: ${file}`).join('\n')
  session.args.splice(
    session.args.indexOf('--tools'),
    0,
    '--append-system-prompt',
    `Your instructions name these pstack skills. Pi does not list them for you; read each one from its file when the instructions call for it:\n${listed}`
  )
}

async function sharedSkillFilesOrFailure(session: Session) {
  try {
    const { files, unresolved } = await projectSkills(
      session.cwd,
      session.piBin,
      session.piEnv,
      skillsTimeoutMs,
      session.signal
    )
    return unresolved.length
      ? notStarted(`pstack skills not in the checkout's project scope: ${unresolved.join(', ')}`)
      : files
  } catch (error) {
    if (session.signal.aborted) return stopped()
    return unableToStart(errorCode(error))
  }
}

async function prepareBennyRun(session: Session) {
  if (session.job.kind === 'custom') return undefined
  const branch = session.job.config.defaultBranch
  try {
    await checkout(session, branch)
  } catch (error) {
    if (session.signal.aborted) {
      if (error instanceof AggregateError) session.err(`${error.message}\n`)
      return stopped()
    }
    return notStarted(`Could not check out origin/${branch} in ${session.repository}: ${errorCode(error)}`)
  }
  const files = await sharedSkillFilesOrFailure(session)
  if (session.signal.aborted) return stopped()
  if (!(files instanceof Map)) return files
  listSkillFilesInSystemPrompt(session, files)
  return undefined
}

const launchFailure = (launched: boolean, reason: string, runDir: string): Outcome =>
  launched
    ? { status: 'unconfirmed', code: 1, error: `Pi run failed after launch (${reason}); inspect ${runDir}` }
    : unableToStart(reason)

const stopped = (): Outcome => ({ status: 'stopped', code: 1, error: 'Stopped before Pi started' })

async function runPi(session: Session): Promise<Outcome> {
  let out: FileHandle | undefined
  let err: FileHandle | undefined
  let child: ChildProcess | undefined
  let forceStop: NodeJS.Timeout | undefined
  const stop = () => {
    const running = child
    if (!running || running.exitCode !== null || running.signalCode !== null) return
    running.kill('SIGTERM')
    forceStop = setTimeout(() => running.kill('SIGKILL'), stopGraceMs).unref()
  }
  try {
    out = await open(session.log, 'wx', privateFileMode)
    err = await open(session.errorLog, 'wx', privateFileMode)
    if (session.signal.aborted) return stopped()
    child = spawn(...piCommand(session.piBin, session.args), {
      cwd: session.cwd,
      env: session.piEnv,
      stdio: ['pipe', out.fd, err.fd]
    })
    session.signal.addEventListener('abort', stop, { once: true })
    const stdin = child.stdin
    if (!stdin) throw Error('Pi started without a prompt stream')
    const exited = once(child, 'exit')
    const sent = finished(stdin).then(
      () => true,
      () => false
    )
    stdin.end(session.prompt)
    await exited
    const code = child.exitCode ?? 1
    const promptSent = code !== 0 || (await sent)
    if (session.signal.aborted) return { status: 'stopped', code: code || 1 }
    if (!promptSent) return { status: 'exited', code: 1, error: 'Pi exited before receiving the job prompt' }
    return { status: 'exited', code }
  } catch (error) {
    return launchFailure(child?.pid !== undefined, errorCode(error), session.runDir)
  } finally {
    session.signal.removeEventListener('abort', stop)
    clearTimeout(forceStop)
    await Promise.allSettled([out?.close(), err?.close()])
  }
}

async function execute(session: Session): Promise<Outcome> {
  const prepared = await prepareBennyRun(session)
  return session.signal.aborted ? stopped() : (prepared ?? (await runPi(session)))
}

async function saveReceipt(session: Session, outcome: Outcome) {
  const receipt = {
    ...outcome,
    eventId: session.eventId,
    cwd: session.cwd,
    log: session.log,
    errorLog: session.errorLog
  }
  await writeFile(join(session.runDir, 'result.json'), JSON.stringify(receipt, null, 2), {
    flag: 'wx',
    mode: privateFileMode
  })
}

export async function runJob(request: JobRun, deps: JobRunDeps = {}): Promise<number> {
  const runtime = runtimeFor(deps)
  const opened = await openSession(request, runtime)
  if (opened.kind === 'existing') return opened.outcome.code
  const { session } = opened
  await admit(runtime, session.runDir, session.eventId, session.dir)
  const outcome = await execute(session)
  await saveReceipt(session, outcome)
  if (outcome.error) session.err(`${outcome.error}\n`)
  session.out(`${JSON.stringify({ code: outcome.code, runDir: session.runDir, log: session.log })}\n`)
  return outcome.code
}
