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
  let once = false
  /** @type {number | undefined} */
  let intervalSeconds
  /** @type {string[]} */
  const paths = []
  let positionalOnly = false
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === undefined) continue
    if (!positionalOnly && arg === '--') {
      positionalOnly = true
    } else if (!positionalOnly && arg === '--once') {
      once = true
    } else if (!positionalOnly && arg === '--interval') {
      if (intervalSeconds !== undefined) throw Error(usage)
      const next = argv[i + 1]
      if (next === undefined) throw Error(usage)
      intervalSeconds = Number(next)
      i += 1
    } else if (!positionalOnly && arg.startsWith('-')) {
      throw Error(usage)
    } else {
      paths.push(arg)
    }
  }
  const effectiveInterval = intervalSeconds ?? defaultIntervalSeconds
  const [first, ...rest] = paths
  if (!first || !Number.isInteger(effectiveInterval) || effectiveInterval < minimumIntervalSeconds) throw Error(usage)
  return { once, intervalSeconds: effectiveInterval, paths: [first, ...rest] }
}

if (import.meta.main) process.exitCode = await watchSlack(parseArgs(process.argv.slice(2)))
