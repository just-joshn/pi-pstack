import { Buffer } from 'node:buffer'
import { type ChildProcess, spawn } from 'node:child_process'

export type SpawnResult = {
  status: number | null
  signal: NodeJS.Signals | null
  stdout: string
  stderr: string
  error: Error | undefined
}

export type RunChildInput = {
  file: string
  args: string[]
  cwd: string
  env: NodeJS.ProcessEnv
  signal: AbortSignal | undefined
}

const failed = (error: Error, signal: NodeJS.Signals | null = null): SpawnResult => ({
  status: null,
  signal,
  stdout: '',
  stderr: '',
  error
})

const toError = (error: unknown): Error => (error instanceof Error ? error : new Error(String(error)))
export const LEAN_OUTPUT_LIMIT = 16_777_216

const collect = (child: ChildProcess, signal: AbortSignal | undefined) =>
  new Promise<SpawnResult>((resolve) => {
    const stdout: string[] = []
    const stderr: string[] = []
    let error: Error | undefined
    let bytes = 0
    let overflow = false
    let settled = false
    const capture = (target: string[]) => (chunk: string) => {
      if (overflow) return
      bytes += Buffer.byteLength(chunk)
      if (bytes <= LEAN_OUTPUT_LIMIT) target.push(chunk)
      else {
        overflow = true
        error = new Error('Lean subprocess output limit exceeded')
        child.kill('SIGKILL')
      }
    }
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', capture(stdout))
    child.stderr?.on('data', capture(stderr))
    const onAbort = () => child.kill('SIGKILL')
    signal?.addEventListener('abort', onAbort, { once: true })

    const finish = (status: number | null, exitSignal: NodeJS.Signals | null) => {
      if (settled) return
      settled = true
      signal?.removeEventListener('abort', onAbort)
      resolve({
        status: overflow ? null : status,
        signal: exitSignal,
        stdout: stdout.join(''),
        stderr: stderr.join(''),
        error
      })
    }

    child.on('error', (err) => {
      error = err
      if (child.pid === undefined) finish(null, null)
    })
    child.on('close', finish)
  })

/** Run one child to completion, never rejecting. An aborted signal kills it with SIGKILL. */
export function runChild(input: RunChildInput): Promise<SpawnResult> {
  if (input.signal?.aborted) return Promise.resolve(failed(new Error('aborted'), 'SIGTERM'))
  try {
    const child = spawn(input.file, input.args, {
      cwd: input.cwd,
      env: input.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    })
    return collect(child, input.signal)
  } catch (error) {
    return Promise.resolve(failed(toError(error)))
  }
}
