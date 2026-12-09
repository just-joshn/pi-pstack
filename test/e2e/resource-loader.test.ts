import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const REPO_ROOT = resolve(import.meta.dirname, '..', '..')
const EXPECTED_SKILL_COUNT = 63

describe('real Pi DefaultResourceLoader e2e', () => {
  it('loads pstack-pi-adaptor extension and discovers all 63 skills with zero errors in a clean Pi runtime', () => {
    const stdout = execFileSync(process.execPath, [resolve(REPO_ROOT, 'scripts', 'verify-parity.mjs')], {
      cwd: REPO_ROOT,
      encoding: 'utf8'
    })
    const report: unknown = JSON.parse(stdout)
    expect(report).toMatchObject({
      status: 'PASS',
      expectedSkillCount: EXPECTED_SKILL_COUNT,
      discoveredSkillCount: EXPECTED_SKILL_COUNT,
      extensionLoadErrors: 0,
      skillDiagnostics: 0,
      failures: []
    })
  })
})
