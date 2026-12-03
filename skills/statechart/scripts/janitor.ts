import fs from 'node:fs'
import type { Readable } from 'node:stream'
import { finished } from 'node:stream/promises'
import { killGroup } from './kill.ts'

export type Kill = (pid: number) => Promise<void>

// Read stdin to its end: the parent writes "exited" once the worker is gone.
const readInput = async (stdin: Readable) => {
  let input = ''
  stdin.setEncoding('utf8')
  stdin.on('data', (chunk: string) => {
    input += chunk
  })
  await finished(stdin).catch((error: unknown) => {
    if (error instanceof Error && 'code' in error && error.code === 'ERR_STREAM_PREMATURE_CLOSE') return
    throw error
  })
  return input
}

/**
 * Remove the staging and temporary folders of a finished check, killing the
 * worker group first unless the worker already reported that it exited.
 */
export const cleanUp = async (pid: number, dirs: readonly string[], input: string, kill: Kill = killGroup) => {
  const running = !input.includes('exited')
  const groupOutlivesWorker = process.platform !== 'win32'
  if (running || groupOutlivesWorker) await kill(pid)
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true })
}

export const janitorMain = async (argv: readonly string[], stdin: Readable, kill: Kill = killGroup) => {
  const [pid, ...dirs] = argv
  const input = await readInput(stdin)
  await cleanUp(Number(pid), dirs, input, kill)
}

if (import.meta.main) await janitorMain(process.argv.slice(2), process.stdin)
