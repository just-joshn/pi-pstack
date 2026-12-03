import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'

import { fail } from './support.ts'

const GIT_MAX_BUFFER = 4_194_304

export function gitIn(pi: ExtensionAPI, cwd: string, signal?: AbortSignal, maxBuffer = GIT_MAX_BUFFER) {
  async function probe(args: string[], at = cwd, limit = maxBuffer) {
    signal?.throwIfAborted()
    const r = await pi.exec('git', args, {
      cwd: at,
      timeout: 30000,
      maxBuffer: limit,
      ...(signal && { signal })
    })
    signal?.throwIfAborted()
    return r.truncated || r.killed ? undefined : r
  }
  async function run(args: string[], at = cwd) {
    const r = await probe(args, at)
    if (!r) fail(`git ${args[0]} failed: output truncated or process stopped`)
    if (r.code !== 0) fail(`git ${args[0]} failed: ${r.stderr}`)
    return r.stdout
  }
  return { probe, run }
}
export type Git = ReturnType<typeof gitIn>
