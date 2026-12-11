import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

async function setup(cwd, git) {
  await writeFile(join(cwd, 'alpha.txt'), 'ALPHA_OK\n')
  await writeFile(join(cwd, 'beta.txt'), 'BETA_OK\n')
  await git('init', '-q')
  await git('add', '.')
  await git('commit', '-qm', 'chore: add slices')
}

const slice = (name, recordsSha) => [
  (ctx) => ({ label: `${name} read`, read: { path: `${ctx.cwd}/${name}.txt` }, expect: new RegExp(`${name.toUpperCase()}_OK`) }),
  (ctx) => ({ text: recordsSha ? `PASS ${name} at SHA ${/[0-9a-f]{40}/.exec(ctx.brief)?.[0]}` : `PASS ${name}` })
]
const head = (results) => /\b[0-9a-f]{40}\b/.exec(results[0] ?? '')?.[0]
const unchanged = (state) => {
  assert.deepEqual(state.commits, ['chore: add slices'])
  assert.deepEqual(state.status, [])
}

// Phases B and C: both slices report against the named SHA, so the swarm reports full coverage.
const coverage = {
  row: 'swarm',
  branch: 'coverage',
  covers: ['f>i', 'j'],
  skill: 'swarm',
  goal: 'Check that each slice file holds its OK marker at the current commit.',
  outcome: 'Two parallel read-only workers each reported PASS with the named SHA, and the workspace stayed unchanged.',
  setup,
  script: [
    { label: 'name the SHA', bash: { command: 'git rev-parse HEAD' }, expect: /^[0-9a-f]{40}/ },
    (_ctx, results) => ({
      label: 'fan out',
      fanout: {
        workers: [
          { brief: `WORKER_alpha Check alpha.txt at SHA ${head(results)}. Report PASS or ISSUES with the SHA.` },
          { brief: `WORKER_beta Check beta.txt at SHA ${head(results)}. Report PASS or ISSUES with the SHA.` }
        ]
      },
      // Claude Code returns parallel results as they finish, so the order is not fixed.
      expect: /^(?=[\s\S]*PASS alpha at SHA [0-9a-f]{40})(?=[\s\S]*PASS beta at SHA [0-9a-f]{40})/
    }),
    { text: '| slice | result |\n| alpha | PASS |\n| beta | PASS |' }
  ],
  workers: { alpha: slice('alpha', true), beta: slice('beta', true) },
  expect: unchanged
}

// Phase C: a result without its SHA is dropped and respawned once. A second miss is a gap, not a pass.
const gap = {
  ...coverage,
  branch: 'respawn-then-gap',
  covers: ['f>g', 'f>i', 'g>e', 'g>h', 'j'],
  goal: 'Check that each slice file holds its OK marker at the current commit, recording the SHA.',
  outcome: 'The worker that omitted the SHA was respawned once, missed again, and was reported as a gap.',
  script: [
    { label: 'name the SHA', bash: { command: 'git rev-parse HEAD' }, expect: /^[0-9a-f]{40}/ },
    (_ctx, results) => ({
      label: 'fan out',
      fanout: {
        workers: [
          { brief: `WORKER_alpha Check alpha.txt at SHA ${head(results)}. Report PASS or ISSUES with the SHA.` },
          { brief: `WORKER_beta Check beta.txt at SHA ${head(results)}. Report PASS or ISSUES with the SHA.` }
        ]
      },
      expect: /PASS beta(?! at SHA)/
    }),
    (_ctx, results) => ({
      label: 'respawn once',
      delegate: { brief: `WORKER_betaretry Check beta.txt at SHA ${head(results)}. Report PASS or ISSUES with the SHA.` },
      expect: /PASS beta(?! at SHA)/
    }),
    { text: '| slice | result |\n| alpha | PASS |\n| beta | gap: no SHA after one respawn |' }
  ],
  workers: { alpha: slice('alpha', true), beta: slice('beta'), betaretry: slice('beta') }
}

export default [coverage, gap]
