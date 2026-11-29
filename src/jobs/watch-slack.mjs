/// <reference types="node" />
import { watchSlack } from './watch-slack.ts'

const usage = 'Usage: node src/jobs/watch-slack.mjs [--once] [--interval <seconds>] <enabled Benny job.json>...'
const defaultIntervalSeconds = 30
const minimumIntervalSeconds = 5

/**
 * @param {string[]} argv arguments after the script path
 * @returns {{ once: boolean, intervalSeconds: number, paths: readonly [string, ...string[]] }}
 */
export function parseArgs(argv) {
  const once = argv.includes('--once')
  const at = argv.indexOf('--interval')
  const intervalSeconds = at < 0 ? defaultIntervalSeconds : Number(argv[at + 1])
  const paths = argv.filter((arg, index) => !arg.startsWith('--') && (at < 0 || index !== at + 1))
  const [first, ...rest] = paths
  if (!first || !Number.isInteger(intervalSeconds) || intervalSeconds < minimumIntervalSeconds) throw Error(usage)
  return { once, intervalSeconds, paths: [first, ...rest] }
}

if (import.meta.main) process.exitCode = await watchSlack(parseArgs(process.argv.slice(2)))
