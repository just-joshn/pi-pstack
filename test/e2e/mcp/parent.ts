import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

import { scriptedModel, type workspace } from './harness.ts'
import { piCli } from './pinned-pi.ts'

const pstack = fileURLToPath(new URL('../../../extensions/pstack.ts', import.meta.url))
const PARENT_TIMEOUT_MS = 90_000
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null

interface Parent {
  /** Pi's project trust for the parent, as `--approve` or `--no-approve` decides it. */
  trusted: boolean
  /** `rpc` can show the approval dialog; `json` cannot. */
  mode: 'rpc' | 'json'
  /** What the operator answers when the dialog appears. */
  approve: boolean
  request: object
  tool?: string
  sessionDir?: string
}

/** Runs a real Pi 1.7.0 parent with the real pstack extension, and reports its approval dialogs and the delegate result. */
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
  const child = spawn(process.execPath, args, { cwd: ws.project, stdio: ['pipe', 'pipe', 'ignore'] })
  // Without a prompt on stdin, print and JSON modes would wait for more input.
  if (mode === 'json') child.stdin.end()
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
  const prompts: string[] = []
  const delegate = Promise.withResolvers<{ isError: boolean; text: string }>()
  const deadline = setTimeout(() => child.kill(), PARENT_TIMEOUT_MS)
  createInterface({ input: child.stdout }).on('line', (line) => {
    const event: unknown = JSON.parse(line)
    if (!isRecord(event)) return
    if (event.type === 'extension_ui_request' && event.method === 'confirm') {
      prompts.push(String(event.message))
      child.stdin.write(`${JSON.stringify({ type: 'extension_ui_response', id: event.id, confirmed: approve })}\n`)
    } else if (event.type === 'tool_execution_end' && event.toolName === tool) {
      delegate.resolve({ isError: event.isError === true, text: JSON.stringify(event.result) })
    }
  })
  void exited.then(() => delegate.reject(new Error(`The parent Pi exited before ${tool} finished`)))
  if (mode === 'rpc') child.stdin.write(`${JSON.stringify({ type: 'prompt', message: prompt })}\n`)
  try {
    return { ...(await delegate.promise), prompts }
  } finally {
    clearTimeout(deadline)
    child.kill()
    await exited
  }
}
