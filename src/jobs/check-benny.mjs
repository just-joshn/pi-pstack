/// <reference types="node" />
import { stat } from 'node:fs/promises'

import { checkJob, projectSkills } from './job-check.ts'

const usage = 'Usage: node src/jobs/check-benny.mjs <target repository> | <Benny job.json>'

/**
 * @param {string[]} argv arguments after the script path
 * @returns {string} the repository or job file to check
 */
export function parseArgs(argv) {
  const [target] = argv
  if (!target) throw Error(usage)
  return target
}

/**
 * Prints the check report and returns the exit code it implies.
 *
 * @param {string} target
 * @param {(text: string) => void} [write]
 * @returns {Promise<number>}
 */
export async function check(target, write = (text) => void process.stdout.write(text)) {
  const report = (await stat(target)).isFile()
    ? await checkJob(target)
    : await projectSkills(target).then(({ unresolved }) => ({ ok: !unresolved.length, unresolved }))
  write(`${JSON.stringify(report, null, 2)}\n`)
  return report.ok ? 0 : 1
}

if (import.meta.main) process.exitCode = await check(parseArgs(process.argv.slice(2)))
