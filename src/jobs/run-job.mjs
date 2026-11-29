/// <reference types="node" />
import { runJob } from './run-job.ts'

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

if (import.meta.main) process.exitCode = await runJob(parseArgs(process.argv.slice(2)))
