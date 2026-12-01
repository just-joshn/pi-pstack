import { mkdtemp, realpath, writeFile } from 'node:fs/promises'
import { delimiter, join, normalize, resolve } from 'node:path'

import { beforeAll, expect, test } from 'vitest'

import { packageRoot } from '../../src/lib/resources.ts'
import { sandbox } from '../integration/host.ts'
import { git, repo } from '../integration/repo.ts'
import { spawned } from '../integration/support.ts'

const codingAgentDirVariable = 'PI_CODING_AGENT_DIR'
const pathVariable = 'PATH'
const auditTimeoutMs = 10_000
const firstStatusColumn = 2
const statusColumnCount = 3

let fixture: { bash: string; bin: string; cwd: string; path: string }

beforeAll(async () => {
  const cwd = await repo()
  const path = join(await realpath(sandbox), 'two words (detached)')
  await git(cwd, 'worktree', 'add', '--detach', path, 'HEAD')
  const bin = await mkdtemp(join(sandbox, 'offline-bin-'))
  await Promise.all(
    ['gh', 'origin'].map((name) => writeFile(join(bin, name), "#!/bin/sh\nprintf '[]\\n'\n", { mode: 0o700 }))
  )
  const bash =
    process.platform === 'win32' ? resolve((await git(cwd, '--exec-path')).trim(), '../../../bin/bash.exe') : 'bash'
  fixture = { bash, bin, cwd, path }
})

test('the packaged worktree audit reports detached worktrees with spaces in their paths', async ({ signal }) => {
  const { bash, bin, cwd, path } = fixture
  const result = await spawned(
    bash,
    [join(packageRoot, 'skills/poteto-mode/scripts/worktree-audit.sh'), '--base', 'HEAD', cwd],
    {
      env: {
        ...process.env,
        [pathVariable]: [bin, process.env.PATH ?? ''].join(delimiter),
        [codingAgentDirVariable]: sandbox
      },
      signal,
      timeout: auditTimeoutMs
    }
  )
  expect(result.status, result.stderr).toBe(0)
  const rows = result.stdout.trimEnd().split('\n').slice(2)
  expect(rows.length).toBe(1)
  expect(normalize(rows[0]?.split('\t').at(-1) ?? '')).toBe(path)
  const status = rows[0]?.split('\t').slice(firstStatusColumn, firstStatusColumn + statusColumnCount) ?? []
  expect(status).toStrictEqual(['YES', 'clean', 'detached'])
})
