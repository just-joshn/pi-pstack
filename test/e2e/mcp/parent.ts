import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

import { isRecord } from '../../../src/lib/validation.ts'
import { scriptedModel, type workspace } from './harness.ts'
import { piCli } from './pinned-pi.ts'

const pstack = fileURLToPath(new URL('../../../extensions/pstack.ts', import.meta.url))
const PARENT_TIMEOUT_MS = 90_000
const STDERR_LIMIT = 4096
const LINE_PREVIEW_LIMIT = 200

interface Parent {
  trusted: boolean
  mode: 'rpc' | 'json'
  approve: boolean
  request: object
  tool?: string
  sessionDir?: string
}

export async function runParent(
  ws: Awaited<ReturnType<typeof workspace>>,
  { trusted, mode, approve, request, tool = 'pstack_delegate', sessionDir }: Parent
) {
  const prompt = `FAKE_CALL ${tool} ${JSON.stringify(request)}`
  const args = [
    ...[piCli, '--mode', mode, trusted ? '--approve' : '--no-approve', '--no-extensions'],
    ...['-e', pstack, '-e', scriptedModel, '--model', 'scripted/echo', '--thinking', 'off'],
    ...(sessionDir ? ['--session-dir', sessionDir] : ['--no-session']),
    ...(mode === 'json' ? ['--', prompt] : [])
  ]
  const child = spawn(process.execPath, args, { cwd: ws.project, stdio: ['pipe', 'pipe', 'pipe'] })
  if (mode === 'json') child.stdin.end()
  let stderr = ''
  child.stderr.on('data', (chunk: Buffer) => {
    stderr = (stderr + chunk.toString('utf8')).slice(-STDERR_LIMIT)
  })
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
  const prompts: string[] = []
  const delegate = Promise.withResolvers<{ isError: boolean; text: string }>()
  const deadline = setTimeout(() => child.kill(), PARENT_TIMEOUT_MS)
  createInterface({ input: child.stdout }).on('line', (line) => {
    let event: unknown
    try {
      event = JSON.parse(line)
    } catch {
      delegate.reject(
        new Error(
          `Non-JSON parent stdout line: ${line.slice(0, LINE_PREVIEW_LIMIT)}${stderr ? `\nstderr: ${stderr}` : ''}`
        )
      )
      return
    }
    if (!isRecord(event)) return
    if (event.type === 'extension_ui_request' && event.method === 'confirm') {
      prompts.push(String(event.message))
      child.stdin.write(`${JSON.stringify({ type: 'extension_ui_response', id: event.id, confirmed: approve })}\n`)
    } else if (event.type === 'tool_execution_end' && event.toolName === tool) {
      delegate.resolve({ isError: event.isError === true, text: JSON.stringify(event.result) })
    }
  })
  void exited.then(() =>
    delegate.reject(new Error(`The parent Pi exited before ${tool} finished${stderr ? `\nstderr: ${stderr}` : ''}`))
  )
  if (mode === 'rpc') child.stdin.write(`${JSON.stringify({ type: 'prompt', message: prompt })}\n`)
  try {
    return { ...(await delegate.promise), prompts }
  } finally {
    clearTimeout(deadline)
    child.kill()
    await exited
  }
}
