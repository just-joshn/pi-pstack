import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { type ExtensionContext, getAgentDir } from '@earendil-works/pi-coding-agent'
import { type Static, Type } from 'typebox'
import { Value } from 'typebox/value'
import { isWithin } from './worker-session.ts'
import { enumSchema } from './workflow.ts'

export const workerIdPattern = /^[a-f0-9-]{36}$/
export const accessModes = ['read', 'worktree'] as const
export const kinds = ['poteto-agent', 'general', 'comment-sicko'] as const

const legacyEntry = 'pstack.worker.v1'
export const workerEntry = 'pstack.worker.v2'
const maxWorkerFileBytes = 16_000_000
const maxLineage = 8
const maxHeaderBytes = 8192
const sessionId = Type.String({ maxLength: 128, pattern: '^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$' })
const legacyRef = Type.Object({
  id: Type.String({ pattern: workerIdPattern.source }),
  access: enumSchema(accessModes),
  kind: enumSchema(kinds),
  file: Type.String({ pattern: '^[0-9TZ_a-f.-]{10,95}\\.jsonl$' })
})
const currentRef = Type.Object({ ...legacyRef.properties, session: sessionId })
const header = Type.Object({
  type: Type.Literal('session'),
  id: sessionId,
  cwd: Type.String(),
  parentSession: Type.Optional(Type.String({ maxLength: 4096 }))
})

type SessionScope = Pick<ExtensionContext, 'cwd' | 'sessionManager'>

export type StoredWorkerRef = Static<typeof currentRef>
export type WorkerRef = Static<typeof legacyRef> & { session?: string }

export function workerRefs(ctx: SessionScope): WorkerRef[] {
  return ctx.sessionManager.getBranch().flatMap((entry): WorkerRef[] => {
    if (entry.type !== 'custom') return []
    if (entry.customType === workerEntry) return Value.Check(currentRef, entry.data) ? [entry.data] : []
    if (entry.customType !== legacyEntry || !Value.Check(legacyRef, entry.data)) return []
    const { id, access, kind, file } = entry.data
    return [{ id, access, kind, file }]
  })
}

export function workerRoot(cwd: string, session: string): string {
  const owner = createHash('sha256').update(cwd).update('\0').update(session).digest('hex')
  return join(getAgentDir(), 'pstack', 'delegates', owner)
}

async function readHeader(path: string): Promise<Static<typeof header> | undefined> {
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    if (!(await file.stat()).isFile()) return undefined
    const buffer = Buffer.alloc(maxHeaderBytes)
    const { bytesRead } = await file.read(buffer, 0, maxHeaderBytes, 0)
    const end = buffer.subarray(0, bytesRead).indexOf(10)
    if (end < 0) return undefined
    const value: unknown = JSON.parse(buffer.subarray(0, end).toString('utf8'))
    return Value.Check(header, value) ? value : undefined
  } finally {
    await file.close()
  }
}

// Old refs have no origin ID. Read bounded headers from Pi's parent chain rather than searching session files.
async function legacyOrigins(ctx: SessionScope, signal?: AbortSignal): Promise<string[]> {
  const ids: string[] = []
  const directory = await realpath(ctx.sessionManager.getSessionDir()).catch(() => undefined)
  let parent = ctx.sessionManager.getHeader()?.parentSession
  while (directory && parent && isAbsolute(parent) && ids.length < maxLineage) {
    signal?.throwIfAborted()
    const path = await realpath(parent).catch(() => undefined)
    if (!path || !isWithin(directory, path)) break
    const found = await readHeader(path).catch(() => undefined)
    if (!found || found.cwd !== ctx.cwd || ids.includes(found.id)) break
    ids.push(found.id)
    parent = found.parentSession
  }
  return ids
}

async function transcriptIn(storage: string, ref: WorkerRef): Promise<string | undefined> {
  let home: string
  let path: string
  try {
    home = await realpath(storage)
    path = await realpath(join(home, ref.id, ref.file))
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined
    throw error
  }
  if (!isWithin(home, path)) throw new Error('Worker session escaped its storage directory.')
  const info = await lstat(path)
  if (!info.isFile() || info.size > maxWorkerFileBytes) throw new Error('Worker session is not a bounded regular file.')
  return path
}

export function transcriptLocator(ctx: SessionScope, signal?: AbortSignal) {
  let lineage: Promise<string[]> | undefined
  return async (ref: WorkerRef): Promise<string | undefined> => {
    signal?.throwIfAborted()
    if (ref.session) return transcriptIn(workerRoot(ctx.cwd, ref.session), ref)
    const current = await transcriptIn(workerRoot(ctx.cwd, ctx.sessionManager.getSessionId()), ref)
    if (current) return current
    lineage ??= legacyOrigins(ctx, signal)
    for (const id of await lineage) {
      signal?.throwIfAborted()
      const found = await transcriptIn(workerRoot(ctx.cwd, id), ref)
      if (found) return found
    }
    return undefined
  }
}
