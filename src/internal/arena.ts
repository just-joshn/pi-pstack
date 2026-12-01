import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { judgeRole, type Role } from '../lib/models.ts'
import type { PoolResult } from '../lib/pool.ts'
import { blindTranscript, readPaths } from '../lib/transcript.ts'
import { errorMessage } from '../lib/validation.ts'

export interface ArenaCandidate {
  model: string
  path: string
  transcript: string | null
}

export interface ArenaJudgeRequest {
  task: string
  model: string
  index: number
  id: string
  readOnly: true
  role: 'general-purpose'
  modelRole: Role
}

export type RunArenaJudge<T extends ArenaCandidate> = (request: ArenaJudgeRequest) => Promise<T>

async function blindCandidates<T extends ArenaCandidate>(dir: string, outputs: PoolResult<T>[]) {
  const blindDir = join(dir, 'blinded')
  await mkdir(blindDir, { mode: 0o700 })
  return Promise.all(
    outputs.map(async (entry, i) => {
      if (entry.status !== 'fulfilled' || !entry.value.transcript) return null
      const { model, transcript, path: worktree } = entry.value
      const projection = blindTranscript(await readFile(transcript, 'utf8'), model)
      if (!projection.trim()) return null
      const path = join(blindDir, `candidate-${i + 1}.jsonl`)
      await writeFile(path, projection, { mode: 0o600 })
      return { path, label: `Candidate ${i + 1}: ${worktree}` }
    })
  )
}

async function judgeArena<T extends ArenaCandidate>(
  dir: string,
  outputs: PoolResult<T>[],
  rubric: string | undefined,
  judge: string,
  judgeId: string,
  run: RunArenaJudge<T>
) {
  const projected = await blindCandidates(dir, outputs)
  const dropouts = projected.flatMap((entry, i) => (entry ? [] : [`candidate-${i + 1}`]))
  const candidates = projected.filter((entry) => entry !== null)
  if (!candidates.length) return { status: 'INCONCLUSIVE: every candidate dropped out', dropouts }
  const files = candidates.map((c) => c.path)
  const worktrees = candidates.map((c) => c.label).join('; ')
  const assessment = await run({
    task: `Judge these ${files.length} anonymous candidate message transcripts: ${files.join(', ')}. Read every file in full, including tool results; rubric: ${rubric}. Score each candidate on each rubric criterion from actual evidence, recommend a base, and note missing artifacts or unverifiable claims. For write candidates, inspect candidate worktrees if necessary: ${worktrees}. Do not infer provider identity.`,
    model: judge,
    index: outputs.length,
    id: judgeId,
    readOnly: true,
    role: 'general-purpose',
    modelRole: judgeRole
  })
  const reads = new Set(assessment.transcript ? readPaths(await readFile(assessment.transcript, 'utf8')) : [])
  const readAudit = files.map((path) => ({ path, read: reads.has(path) }))
  return {
    ...assessment,
    readAudit,
    dropouts,
    status: readAudit.every((entry) => entry.read)
      ? 'reviewed'
      : 'INCONCLUSIVE: judge did not read every projected transcript'
  }
}

export function arenaJudgment<T extends ArenaCandidate>(
  dir: string,
  outputs: PoolResult<T>[],
  rubric: string | undefined,
  judge: string | undefined,
  judgeId: string,
  run: RunArenaJudge<T>
) {
  return judge
    ? judgeArena(dir, outputs, rubric, judge, judgeId, run).catch((error: unknown) => ({
        status: 'INCONCLUSIVE: could not complete arena judgment',
        model: judge,
        error: errorMessage(error)
      }))
    : { status: "skipped: no available judge from a vendor other than the parent's" }
}
