import { mkdir, readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'

import { expect, test } from 'vitest'

import { playbookRoutes, playbookSteps } from '../../src/lib/playbooks.ts'
import { pool } from '../../src/lib/pool.ts'
import { restore } from '../../src/lib/state.ts'
import { workspace } from './mcp/harness.ts'
import { runParent } from './mcp/parent.ts'

const ROUTE_COUNT = 22
const CONCURRENCY = 4
const TIMEOUT_MS = 90_000

async function startInPi(ws: Awaited<ReturnType<typeof workspace>>, route: string) {
  const sessionDir = join(ws.dir, route)
  await mkdir(sessionDir)
  const goal = `Exercise the ${route} plan without doing external work`
  const output = await runParent(ws, {
    trusted: false,
    mode: 'rpc',
    approve: true,
    sessionDir,
    tool: 'pstack_plan',
    request: { action: 'start', route, goal }
  })
  if (output.isError) throw Error(`${route}: ${output.text}`)
  const files = (await readdir(sessionDir, { recursive: true })).filter((name) => name.endsWith('.jsonl'))
  const [file] = files
  if (!file || files.length !== 1) throw Error(`${route}: expected one native transcript, found ${files.length}`)
  const entries = (await readFile(join(sessionDir, file), 'utf8'))
    .trim()
    .split('\n')
    .map((line): unknown => JSON.parse(line))
  return { goal, route, plan: restore(entries).plan }
}

test('all 22 authored routes initialize and persist their actual todos in independent Pi processes', {
  timeout: TIMEOUT_MS
}, async () => {
  const ws = await workspace()
  expect(playbookRoutes).toHaveLength(ROUTE_COUNT)
  const runs = await pool(playbookRoutes, CONCURRENCY, (route) => startInPi(ws, route))
  expect(runs).toHaveLength(ROUTE_COUNT)
  for (const run of runs) {
    if (run.status === 'rejected') throw Error(run.reason)
    const { route, goal, plan } = run.value
    expect(plan, route).toMatchObject({ route, goal, phase: 'active' })
    expect(
      plan?.tasks.map((task) => task.text),
      route
    ).toEqual(playbookSteps(route))
  }
})
