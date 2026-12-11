import { fileURLToPath } from 'node:url'
import {
  createAgentSession,
  DefaultResourceLoader,
  type ExtensionUIContext,
  SessionManager,
  SettingsManager
} from '@earendil-works/pi-coding-agent'
import { vi } from 'vitest'
import pstack from '../../extensions/pstack-pi-adaptor.ts'
import type { TestFixture } from './model-fixture.mts'

export async function createFixtureSession(
  fixture: TestFixture,
  mode: 'print' | 'rpc' = 'print',
  projectTrusted = false,
  persist = true
) {
  const { agent: agentDir, cwd } = fixture
  vi.stubEnv('PI_CODING_AGENT_DIR', agentDir)
  const settingsManager = SettingsManager.inMemory({ retry: { enabled: false } }, { projectTrusted })
  const sessionManager = persist ? SessionManager.create(cwd) : SessionManager.inMemory(cwd)
  let ui: ExtensionUIContext | undefined
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    additionalSkillPaths: [fileURLToPath(new URL('../../skills/', import.meta.url))],
    extensionFactories: [
      pstack,
      (pi) =>
        pi.on('session_start', (_event, ctx) => {
          ui = ctx.ui
        })
    ]
  })
  await loader.reload()
  const { session } = await createAgentSession({
    cwd,
    agentDir,
    settingsManager,
    sessionManager,
    resourceLoader: loader
  })
  await session.bindExtensions({ mode })
  if (!ui) throw new Error('Pi did not bind a UI context.')
  return { session, sessionManager, ui }
}
