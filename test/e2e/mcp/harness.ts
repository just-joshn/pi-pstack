import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { onTestFinished, vi } from 'vitest'

import { piCli } from './pinned-pi.ts'
import { workerArgs } from '../../../src/internal/delegate.ts'
import { hasErrorCode } from '../../../src/internal/support.ts'
import { runWorkerProcess } from '../../../src/internal/worker-process.ts'
import { spawned } from '../../integration/support.ts'

const WORKER_TIMEOUT_MS = 60_000

export const scriptedModel = fileURLToPath(new URL('./scripted-model.ts', import.meta.url))
const stdioServer = fileURLToPath(new URL('./stdio-server.ts', import.meta.url))

/** An `mcp.json` entry that starts the harmless echo server and records each start in `marker`. */
export const echoServer = (marker: string) => ({ command: process.execPath, args: [stdioServer, marker] })

/** The scripted model calls this tool and reports what came back, or why the server's tool is missing. */
export const echoPrompt = (tool: string) =>
  `FAKE_CALL codemode ${JSON.stringify({
    code: `try { return JSON.stringify(await tools.${tool}({ text: "hi" })) } catch (error) { return "UNAVAILABLE " + error.message }`
  })}`

export async function starts(marker: string) {
  try {
    return (await readFile(marker, 'utf8')).split('\n').filter(Boolean).length
  } catch (error) {
    if (hasErrorCode(error, 'ENOENT')) return 0
    throw error
  }
}

const gitIdentity = ['-c', 'user.name=Test', '-c', 'user.email=test@example.com']
async function git(cwd: string, ...args: string[]) {
  const run = await spawned('git', [...gitIdentity, ...args], { cwd })
  if (run.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${run.stderr}`)
}

/**
 * An isolated Pi home with no user-level MCP servers, and an empty Git project. `configure` commits the project's
 * `.pi/mcp.json`, so a detached checkout of HEAD holds the same file, as a real worker's checkout would.
 */
export async function workspace() {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'pstack-mcp-')))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const agent = join(dir, 'agent')
  const project = join(dir, 'project')
  await mkdir(join(project, '.pi'), { recursive: true })
  await mkdir(agent)
  vi.stubEnv('PI_CODING_AGENT_DIR', agent)
  vi.stubEnv('PI_OFFLINE', '1')
  await git(project, 'init', '-q')
  const config = join(project, '.pi', 'mcp.json')
  return {
    dir,
    agent,
    project,
    config,
    marker: (name: string) => join(dir, `${name}.starts`),
    async configure(servers: Record<string, unknown>) {
      await writeFile(config, JSON.stringify({ mcpServers: servers }))
      await git(project, 'add', '.')
      await git(project, 'commit', '-qm', 'project MCP config', '--allow-empty')
    }
  }
}

/**
 * Starts one real Pi worker with pstack's own arguments. Benny workers load no provider extension, so the scripted
 * model is added after those arguments instead; it supplies a model and nothing that touches MCP.
 */
export async function runWorker(
  ws: Awaited<ReturnType<typeof workspace>>,
  options: { cwd: string; readOnly: boolean; tool: string; mcpGrant?: string }
) {
  const sessionDir = await mkdtemp(join(ws.dir, 'session-'))
  const args = workerArgs({
    model: 'scripted/echo',
    thinking: 'off',
    readOnly: options.readOnly,
    mcpGrant: options.mcpGrant,
    sessionDir,
    sessionId: basename(sessionDir),
    prompt: echoPrompt(options.tool)
  })
  args.splice(args.lastIndexOf('--'), 0, '-e', scriptedModel)
  return runWorkerProcess({ bin: piCli, args, cwd: options.cwd, timeoutMs: WORKER_TIMEOUT_MS })
}
