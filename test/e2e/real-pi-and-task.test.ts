import { execFileSync } from 'node:child_process'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createIsolatedWorktree, removeIsolatedWorktree, summarizeWorktreeChanges } from '../../src/worktree.ts'
import { createExtensionHarness, extractFirstText, extractTaskId } from '../helpers/mock-pi.ts'

const SCRIPT_MODE = 0o755
const SHORT_TIMEOUT_SECONDS = 15
const TINY_TIMEOUT_SECONDS = 1

async function createFakePiBin(dir: string): Promise<string> {
  const binPath = join(dir, 'fake-pi.mjs')
  const script = `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes("FAIL_ME")) {
  process.stderr.write("simulated failure\\n");
  process.exit(1);
}
if (args.includes("SLEEP_ME")) {
  setTimeout(() => process.exit(0), 10000);
} else {
  const payload = {
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "ARGS:" + JSON.stringify(args) }]
    }
  };
  process.stdout.write(JSON.stringify(payload) + "\\n");
}
`
  await writeFile(binPath, script, 'utf8')
  await chmod(binPath, SCRIPT_MODE)
  return binPath
}

async function initTempGitRepo(): Promise<string> {
  const workDir = await mkdtemp(join(tmpdir(), 'pstack-pi-adaptor-e2e-repo-'))
  execFileSync('git', ['init', '-b', 'main'], { cwd: workDir })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: workDir })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: workDir })
  await writeFile(join(workDir, 'README.md'), '# hello\n')
  execFileSync('git', ['add', 'README.md'], { cwd: workDir })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: workDir })
  return workDir
}

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('pstack_task foreground and resume e2e', () => {
  it('runs foreground, readonly, poteto-agent, resume, and failure cases', async () => {
    const workDir = await initTempGitRepo()
    try {
      vi.stubEnv('PI_PSTACK_PI_BIN', await createFakePiBin(workDir))
      const h = createExtensionHarness(workDir)
      const ctx = h.makeCtx(false)
      const task = h.tools.get('pstack_task')
      const status = h.tools.get('pstack_task_status')

      expect(extractFirstText(await status?.execute('s0', { action: 'list' }, undefined, undefined, ctx))).toBe(
        'No tasks.'
      )

      const updates: string[] = []
      const fg = await task?.execute(
        't1',
        {
          prompt: 'inspect readme',
          agent: 'poteto-agent',
          readonly: true,
          model: 'claude-opus-5-5-xhigh-fast',
          fileAttachments: ['README.md'],
          timeoutSeconds: SHORT_TIMEOUT_SECONDS
        },
        undefined,
        (u) => updates.push(extractFirstText(u)),
        ctx
      )
      expect(extractFirstText(fg)).toContain('read,grep,find,ls')
      expect(extractFirstText(fg)).toContain('Poteto subagent')
      expect(updates.length).toBeGreaterThan(0)

      const taskId = extractTaskId(fg)
      const resumed = await task?.execute('t2', { prompt: 'follow up', resume: taskId }, undefined, undefined, ctx)
      expect(extractFirstText(resumed)).toContain('status: completed')

      await expect(task?.execute('t3', { prompt: 'FAIL_ME' }, undefined, undefined, ctx)).rejects.toThrow(
        /simulated failure/
      )
      await expect(task?.execute('t4', { prompt: 'x', resume: 'missing' }, undefined, undefined, ctx)).rejects.toThrow(
        /Unknown taskId/
      )
      await expect(
        status?.execute('s1', { action: 'get', taskId: 'missing' }, undefined, undefined, ctx)
      ).rejects.toThrow(/Task not found/)
    } finally {
      await rm(workDir, { recursive: true, force: true })
    }
  })
})

describe('pstack_task background, abort, timeout, and worktree e2e', () => {
  it('handles background wait/stop, abort, and timeout', async () => {
    const workDir = await initTempGitRepo()
    try {
      vi.stubEnv('PI_PSTACK_PI_BIN', await createFakePiBin(workDir))
      const h = createExtensionHarness(workDir)
      const ctx = h.makeCtx(false)
      const task = h.tools.get('pstack_task')
      const status = h.tools.get('pstack_task_status')

      const bgFast = await task?.execute('b1', { prompt: 'quick', background: true }, undefined, undefined, ctx)
      const fastId = extractTaskId(bgFast)
      expect(
        extractFirstText(await status?.execute('w1', { action: 'wait', taskId: fastId }, undefined, undefined, ctx))
      ).toContain('status: completed')
      expect(
        extractFirstText(await status?.execute('g1', { action: 'get', taskId: fastId }, undefined, undefined, ctx))
      ).toContain('status: completed')

      const bgSlow = await task?.execute('b2', { prompt: 'SLEEP_ME', background: true }, undefined, undefined, ctx)
      const slowId = extractTaskId(bgSlow)
      await expect(task?.execute('b3', { prompt: 'x', resume: slowId }, undefined, undefined, ctx)).rejects.toThrow(
        /still running/
      )
      expect(extractFirstText(await status?.execute('l1', { action: 'list' }, undefined, undefined, ctx))).toContain(
        slowId
      )
      expect(
        extractFirstText(await status?.execute('st1', { action: 'stop', taskId: slowId }, undefined, undefined, ctx))
      ).toContain('status: aborted')

      const abortedCtrl = new AbortController()
      abortedCtrl.abort()
      const preAborted = await task?.execute('b4', { prompt: 'SLEEP_ME' }, abortedCtrl.signal, undefined, ctx)
      expect(extractFirstText(preAborted)).toContain('status: aborted')

      await expect(
        task?.execute('b5', { prompt: 'SLEEP_ME', timeoutSeconds: TINY_TIMEOUT_SECONDS }, undefined, undefined, ctx)
      ).rejects.toThrow(/status: failed/)

      await h.emit('session_shutdown', {}, ctx)
    } finally {
      await rm(workDir, { recursive: true, force: true })
    }
  })
})

describe('pstack_task git worktree e2e', () => {
  it('creates, summarizes, and cleans up isolated git worktrees', async () => {
    const workDir = await initTempGitRepo()
    try {
      vi.stubEnv('PI_PSTACK_PI_BIN', await createFakePiBin(workDir))
      const h = createExtensionHarness(workDir)
      const ctx = h.makeCtx(false)
      const task = h.tools.get('pstack_task')

      const wtRes = await task?.execute(
        'b6',
        { prompt: 'wt', isolation: 'worktree', baseBranch: 'main' },
        undefined,
        undefined,
        ctx
      )
      expect(extractFirstText(wtRes)).toContain('worktree:')

      const handle = await createIsolatedWorktree(workDir)
      expect(await summarizeWorktreeChanges(handle)).toBe('Clean worktree (no changes).')
      await writeFile(join(handle.path, 'README.md'), '# modified\n')
      await writeFile(join(handle.path, 'dirty.txt'), 'changed\n')
      const summary = await summarizeWorktreeChanges(handle)
      expect(summary).toContain('dirty.txt')
      expect(summary).toContain('Diff stat:')
      await removeIsolatedWorktree(handle)
      await expect(createIsolatedWorktree(workDir, 'nonexistent-ref-xyz')).rejects.toThrow()
    } finally {
      await rm(workDir, { recursive: true, force: true })
    }
  })
})

describe('pstack_task spawn error and shutdown cleanup e2e', () => {
  it('handles spawn errors and aborts active tasks on session_shutdown', async () => {
    const workDir = await initTempGitRepo()
    try {
      vi.stubEnv('PI_PSTACK_PI_BIN', join(workDir, 'does-not-exist-pi'))
      const h = createExtensionHarness(workDir)
      const ctx = h.makeCtx(false)
      const task = h.tools.get('pstack_task')
      await expect(task?.execute('e1', { prompt: 'hi', timeoutSeconds: 0 }, undefined, undefined, ctx)).rejects.toThrow(
        /ENOENT/
      )

      vi.stubEnv('PI_PSTACK_PI_BIN', await createFakePiBin(workDir))
      const running = await task?.execute('e2', { prompt: 'SLEEP_ME', background: true }, undefined, undefined, ctx)
      const runId = extractTaskId(running)
      const waitCtrl = new AbortController()
      waitCtrl.abort()
      const waitAborted = await h.tools
        .get('pstack_task_status')
        ?.execute('e2b', { action: 'wait', taskId: runId }, waitCtrl.signal, undefined, ctx)
      expect(extractFirstText(waitAborted)).toContain('status: running')

      await h.emit('session_shutdown', {}, ctx)
      const listed = await h.tools
        .get('pstack_task_status')
        ?.execute('e3', { action: 'list' }, undefined, undefined, ctx)
      expect(extractFirstText(listed)).toBe('No tasks.')
    } finally {
      await rm(workDir, { recursive: true, force: true })
    }
  })
})
