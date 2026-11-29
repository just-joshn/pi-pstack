import { mkdtemp } from 'node:fs/promises'
import { join } from 'node:path'

import { Type } from 'typebox'
import { checkedPayload } from './checked-payload.ts'
import { readResult, sandbox, type ToolResponse } from './host.ts'
import { spawned } from './support.ts'

export async function git(cwd: string, ...args: string[]) {
  const run = await spawned('git', args, { cwd })
  if (run.status !== 0) throw new Error(`git failed: ${run.stderr}`)
  return run.stdout
}
export const commit = (cwd: string, message: string) =>
  git(cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-qm', message)
export async function repo() {
  const cwd = await mkdtemp(join(sandbox, 'repo-'))
  await git(cwd, 'init', '-q')
  await commit(cwd, 'initial')
  return cwd
}

export interface Audited {
  path: string
  bare: boolean
  prunable: boolean
  merged: boolean | null
  dirty: boolean | null
  ignored: number | null
  activeWorker: boolean
}
const createdSchema = Type.Object({ path: Type.String(), base: Type.String() })
const removedSchema = Type.Object({ removed: Type.String() })
const auditedSchema = Type.Object({
  path: Type.String(),
  bare: Type.Boolean(),
  prunable: Type.Boolean(),
  merged: Type.Union([Type.Boolean(), Type.Null()]),
  dirty: Type.Union([Type.Boolean(), Type.Null()]),
  ignored: Type.Union([Type.Number(), Type.Null()]),
  activeWorker: Type.Boolean()
})
const auditsSchema = Type.Array(
  Type.Union([
    Type.Object({ status: Type.Literal('fulfilled'), value: auditedSchema }),
    Type.Object({ status: Type.Literal('rejected'), reason: Type.String() })
  ])
)
export const created = (response: ToolResponse) => checkedPayload(createdSchema, readResult(response))
export const removed = (response: ToolResponse) => checkedPayload(removedSchema, readResult(response)).removed
export const audits = (response: ToolResponse) =>
  checkedPayload(auditsSchema, readResult(response)).flatMap((entry) =>
    entry.status === 'fulfilled' ? [entry.value] : []
  )
export const audited = (response: ToolResponse, path: string) => audits(response).find((entry) => entry.path === path)
