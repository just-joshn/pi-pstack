import { EventEmitter, once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const httpOk = 200
const httpBadRequest = 400
const httpNotFound = 404
const httpError = 500

export interface FixtureRequest {
  model: string
  messages: Array<{ role: string; content?: unknown }>
  tools?: unknown[]
  stream?: boolean
}

interface FixtureReply {
  text?: string
  error?: string
  calls?: Array<{ name: string; args: Record<string, unknown> }>
}

function openai(request: FixtureRequest, result: FixtureReply, response: ServerResponse, id: number) {
  const calls = result.calls?.map(({ name, args }, index) => ({
    index,
    id: `call_${id}_${index}`,
    type: 'function',
    function: { name, arguments: JSON.stringify(args) }
  }))
  const delta = calls ? { ['tool_calls']: calls } : { content: result.text }
  response.writeHead(httpOk, { 'content-type': 'text/event-stream' })
  response.end(
    `data: ${JSON.stringify({
      id: `fixture_${id}`,
      object: 'chat.completion.chunk',
      created: 1,
      model: request.model,
      choices: [{ index: 0, delta: { role: 'assistant', ...delta }, ['finish_reason']: calls ? 'tool_calls' : 'stop' }]
    })}\n\ndata: [DONE]\n\n`
  )
}

function anthropic(request: FixtureRequest, result: FixtureReply, response: ServerResponse, id: number) {
  const usage = {
    ['input_tokens']: 1,
    ['output_tokens']: 1,
    ['cache_creation_input_tokens']: 0,
    ['cache_read_input_tokens']: 0
  }
  const message = {
    id: `msg_fixture_${id}`,
    type: 'message',
    model: request.model,
    role: 'assistant',
    content: [],
    ['stop_reason']: null,
    usage
  }
  const content = result.calls?.map(({ name, args }, index) => ({
    type: 'tool_use',
    id: `toolu_fixture_${id}_${index}`,
    name,
    input: args
  })) ?? [{ type: 'text', text: result.text }]
  const stopReason = result.calls ? 'tool_use' : 'end_turn'
  if (request.stream !== true) {
    response.writeHead(httpOk, { 'content-type': 'application/json' }).end(
      JSON.stringify({
        ...message,
        content,
        ['stop_reason']: stopReason
      })
    )
    return
  }
  const records = [
    { type: 'message_start', message },
    ...content.flatMap((block, index) => anthropicBlock(block, index)),
    { type: 'message_delta', delta: { ['stop_reason']: stopReason, ['stop_sequence']: null }, usage },
    { type: 'message_stop' }
  ]
  response.writeHead(httpOk, { 'content-type': 'text/event-stream' })
  response.end(records.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''))
}

function anthropicBlock(
  block:
    | { type: string; text?: string | undefined }
    | {
        type: string
        id: string
        name: string
        input: Record<string, unknown>
      },
  index: number
) {
  const start = 'input' in block ? { ...block, input: {} } : { type: 'text', text: '' }
  const delta =
    'input' in block
      ? { type: 'input_json_delta', ['partial_json']: JSON.stringify(block.input) }
      : { type: 'text_delta', text: block.text }
  return [
    { type: 'content_block_start', index, ['content_block']: start },
    { type: 'content_block_delta', index, delta },
    { type: 'content_block_stop', index }
  ]
}

type Reply = (
  request: FixtureRequest,
  response: ServerResponse
) => FixtureReply | undefined | Promise<FixtureReply | undefined>

function isRequest(value: unknown): value is FixtureRequest {
  return (
    !!value &&
    typeof value === 'object' &&
    'model' in value &&
    typeof value.model === 'string' &&
    'messages' in value &&
    Array.isArray(value.messages)
  )
}

function fixtureServer(reply: Reply, requests: FixtureRequest[], events: EventEmitter) {
  const handle = async (request: IncomingMessage, response: ServerResponse) => {
    const route = request.url?.split('?')[0]
    if (request.method !== 'POST' || (route !== '/v1/chat/completions' && route !== '/v1/messages')) {
      response.writeHead(httpNotFound).end()
      return
    }
    request.setEncoding('utf8')
    let body = ''
    for await (const chunk of request) body += chunk
    const payload: unknown = JSON.parse(body)
    if (!isRequest(payload)) throw new Error('Expected a model request')
    requests.push(payload)
    events.emit('request', payload)
    const result = await reply(payload, response)
    if (result === undefined) return
    if (result.error) {
      response
        .writeHead(httpBadRequest, { 'content-type': 'application/json' })
        .end(JSON.stringify({ error: { message: result.error } }))
      return
    }
    if (route === '/v1/messages') anthropic(payload, result, response, requests.length)
    else openai(payload, result, response, requests.length)
  }
  return createServer((request, response) => {
    void handle(request, response).catch((error: unknown) => {
      response.writeHead(httpError).end(String(error))
    })
  })
}

function fixtureModels(url: string) {
  const model = (id: string) => ({
    id,
    name: id,
    reasoning: false,
    input: ['text'],
    contextWindow: 50_000,
    maxTokens: 1000
  })
  const provider = (models: ReturnType<typeof model>[]) => ({
    baseUrl: `${url}/v1`,
    api: 'openai-completions',
    apiKey: 'fixture-only',
    models
  })
  return {
    providers: {
      fixture: provider([model('fixture-model'), model('claude-opus-5-5')]),
      'fixture-alt': provider([model('gemini-4-neon')])
    }
  }
}

export async function fixture(reply: Reply) {
  const root = await mkdtemp(join(tmpdir(), 'pstack-fixture-'))
  const agent = join(root, 'agent')
  const cwd = join(root, 'workspace')
  await Promise.all([mkdir(agent), mkdir(cwd)])
  const requests: FixtureRequest[] = []
  const events = new EventEmitter()
  const server = fixtureServer(reply, requests, events)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Fixture did not allocate a port.')
  const url = `http://127.0.0.1:${address.port}`
  await writeFile(join(agent, 'models.json'), JSON.stringify(fixtureModels(url)))
  await writeFile(
    join(agent, 'settings.json'),
    JSON.stringify({ retry: { enabled: false }, compaction: { enabled: false } })
  )
  const env = Object.fromEntries(
    Object.entries({
      ['PATH']: process.env.PATH,
      ['HOME']: root,
      ['USERPROFILE']: root,
      ['PI_OFFLINE']: '1',
      ['SystemRoot']: process.env.SystemRoot
    }).filter(([, value]) => value !== undefined)
  )
  return {
    agent,
    cwd,
    root,
    requests,
    url,
    events,
    env,
    async close() {
      server.closeAllConnections()
      await new Promise<void>((done) => server.close(() => done()))
      await rm(root, { force: true, recursive: true })
    }
  }
}

export type TestFixture = Awaited<ReturnType<typeof fixture>>
