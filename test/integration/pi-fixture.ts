import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Model } from '@earendil-works/pi-ai'
import {
  createAgentSession,
  createEventBus,
  DefaultResourceLoader,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionToolContext,
  ModelRegistry,
  ModelRuntime,
  SessionManager,
  SettingsManager
} from '@earendil-works/pi-coding-agent'
import { afterAll } from 'vitest'

interface SessionFixture {
  api: ExtensionAPI
  context: ExtensionCommandContext
  modelRuntime: ModelRuntime
  dispose(): void
}

async function setupFixture(cwd: string): Promise<SessionFixture> {
  const settingsManager = SettingsManager.inMemory()
  const modelRuntime = await ModelRuntime.create({
    authPath: join(cwd, 'auth.json'),
    modelsPath: null,
    modelsStorePath: join(cwd, 'models-cache'),
    allowModelNetwork: false,
    refreshOnCreate: false
  })
  let api: ExtensionAPI | undefined
  let context: ExtensionCommandContext | undefined
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir: cwd,
    settingsManager,
    noExtensions: true,
    noContextFiles: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    extensionFactories: [
      (fixtureApi) => {
        api = fixtureApi
        fixtureApi.registerCommand('fixture-context', {
          handler: async (_args, ctx) => {
            context = ctx
          }
        })
      }
    ]
  })
  await resourceLoader.reload()
  const { session } = await createAgentSession({
    cwd,
    agentDir: cwd,
    settingsManager,
    modelRuntime,
    resourceLoader,
    sessionManager: SessionManager.inMemory(cwd)
  })
  try {
    await session.prompt('/fixture-context')
    if (!api || !context) throw Error('Pi did not initialize the fixture session')
    return { api, context, modelRuntime, dispose: () => session.dispose() }
  } catch (error) {
    session.dispose()
    throw error
  }
}

const directory = await mkdtemp(join(tmpdir(), 'pi-pstack-sdk-'))
afterAll(() => rm(directory, { recursive: true, force: true }))
const defaults = await setupFixture(directory)
afterAll(defaults.dispose)

type Context = ExtensionCommandContext & ExtensionToolContext
export function testPi(overrides: Partial<ExtensionAPI> = {}): ExtensionAPI {
  return { ...defaults.api, events: createEventBus(), ...overrides }
}

export function testContext(overrides: Partial<Context> = {}): Context {
  return {
    ...defaults.context,
    tools: [],
    executeTool: () => Promise.reject(Error('Unexpected nested tool call')),
    ...overrides
  }
}

export function testRegistry(): ModelRegistry {
  return new ModelRegistry(defaults.modelRuntime)
}

export function model(provider: string, id: string): Model<'openai-responses'> {
  return {
    api: 'openai-responses',
    id,
    name: id,
    provider,
    baseUrl: 'http://127.0.0.1',
    reasoning: true,
    thinkingLevelMap: { xhigh: 'xhigh', max: 'max' },
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 1024,
    maxTokens: 128
  }
}
