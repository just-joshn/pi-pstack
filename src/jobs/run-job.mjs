/// <reference types="node" />
import { isRecord } from '../lib/validation.ts'
import { runJob } from './run-job.ts'

/** @import { Announce, JobRun } from './run-job.ts' */

const usage = 'Usage: node src/jobs/run-job.mjs --run <reviewed enabled job.json> [signed-event.json]'

/**
 * Every flag this entry accepts, validated before any state is read.
 *
 * @param {string[]} argv arguments after the script path
 * @returns {{ jobFile: string, eventFile: string | undefined }}
 */
export function parseArgs(argv) {
  const [flag, jobFile, eventFile] = argv
  if (flag !== '--run' || !jobFile) throw Error(usage)
  return { jobFile, eventFile }
}

/** @param {JobRun} request */
export async function main(request) {
  const controller = new AbortController()
  const stop = () => controller.abort()
  /** @param {unknown} message */
  const onMessage = (message) => {
    if (isRecord(message) && message.type === 'stop') stop()
  }
  /** @type {Announce | undefined} */
  const announce =
    process.send && process.connected
      ? (message) =>
          new Promise((done, reject) => {
            process.send?.(message, (error) => (error ? reject(error) : done()))
          })
      : undefined
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  process.on('message', onMessage)
  process.channel?.unref()
  try {
    return await runJob(request, { signal: controller.signal, announce })
  } finally {
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
    process.off('message', onMessage)
  }
}

if (import.meta.main) process.exitCode = await main(parseArgs(process.argv.slice(2)))
