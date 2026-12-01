// A harmless MCP server over stdio with one read-only echo tool. Each start appends a line to the file named
// by its first argument, which is how a test sees whether Pi started it.
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const [marker] = process.argv.slice(2)
if (marker) appendFileSync(marker, `start ${process.pid}\n`)

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null
const echo = {
  name: 'echo',
  description: 'Return the given text',
  inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
  annotations: { readOnlyHint: true }
}

function answer(method: unknown, params: unknown): object {
  if (method === 'initialize') {
    const protocolVersion = isRecord(params) ? params.protocolVersion : undefined
    return { protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } }
  }
  if (method === 'tools/list') return { tools: [echo] }
  if (method === 'tools/call' && isRecord(params) && isRecord(params.arguments))
    return { content: [{ type: 'text', text: `echo:${String(params.arguments.text)}` }] }
  return {}
}

createInterface({ input: process.stdin }).on('line', (line) => {
  const request: unknown = JSON.parse(line)
  // Notifications carry no id and get no reply.
  if (!isRecord(request) || request.id === undefined) return
  const result = answer(request.method, request.params)
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: request.id, result })}\n`)
})
