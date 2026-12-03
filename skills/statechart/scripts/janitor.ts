import fs from 'node:fs'
import type { Readable } from 'node:stream'
import { finished } from 'node:stream/promises'
import { killGroup } from './kill.ts'

export type Kill = (pid: number) => Promise<void>

// Read stdin to its end: the parent writes "exited" once the worker is gone.
const readInput = async (stdin: Readable): Promise<{ input: string; error: unknown }> => {
  let input = ''
  stdin.setEncoding('utf8')
  stdin.on('data', (chunk: string) => {
    input += chunk
  })
  try {
    await finished(stdin)
    return { input, error: undefined }
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ERR_STREAM_PREMATURE_CLOSE') {
      return { input, error: undefined }
    }
    return { input, error }
  }
}

/**
 * Remove the staging and temporary folders of a finished check, killing the
 * worker group first unless the worker already reported that it exited.
 */
export const cleanUp = async (pid: number, dirs: readonly string[], input: string, kill: Kill = killGroup) => {
  const running = !input.includes('exited')
  const groupOutlivesWorker = process.platform !== 'win32'
  let cleanupError: unknown
  if (running || groupOutlivesWorker) {
    try {
      await kill(pid)
    } catch (error) {
      cleanupError ??= error
    }
  }
  for (const dir of dirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch (error) {
      cleanupError ??= error
    }
  }
  if (cleanupError !== undefined) throw cleanupError
}

export const janitorMain = async (argv: readonly string[], stdin: Readable, kill: Kill = killGroup) => {
  const [pid, ...dirs] = argv
  const { input, error: stdinError } = await readInput(stdin)
  let cleanupError: unknown
  try {
    await cleanUp(Number(pid), dirs, input, kill)
  } catch (error) {
    cleanupError = error
  }
  if (stdinError !== undefined) throw stdinError
  if (cleanupError !== undefined) throw cleanupError
}

if (import.meta.main) await janitorMain(process.argv.slice(2), process.stdin)
