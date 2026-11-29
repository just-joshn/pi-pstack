import { mkdtemp, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { expect, onTestFinished, test } from 'vitest'

import { spawned } from '../integration/support.ts'

const jobs = fileURLToPath(new URL('../../src/jobs', import.meta.url))

for (const script of ['check-benny.mjs', 'run-job.mjs', 'watch-slack.mjs']) {
  test(`${script} validates CLI arguments when launched through a linked directory`, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pstack-job-cli-'))
    onTestFinished(() => rm(dir, { recursive: true, force: true }))
    const linked = join(dir, 'jobs')
    await symlink(jobs, linked, process.platform === 'win32' ? 'junction' : 'dir')

    const result = await spawned(process.execPath, [join(linked, script)], { timeout: 4000 })
    expect(result).toMatchObject({ status: 1, stdout: '', stderr: expect.stringContaining('Error: Usage:') })
  })
}
