import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'

import { registerLoop } from '../src/loop.ts'
import { createMode, registerModeCommands } from '../src/mode.ts'
import { registerModelSetup } from '../src/models.ts'
import { activePlan, registerState } from '../src/state.ts'
import { registerTodos } from '../src/todos.ts'
import { registerAuditCards } from '../src/ui.ts'
import { registerVerification } from '../src/verification.ts'
import { createWorkers } from '../src/workers.ts'

export default function pstack(pi: ExtensionAPI) {
  const workers = createWorkers(pi)
  const mode = createMode(pi, () => workers.summary())
  const pauseWatches = registerVerification(pi, () => activePlan(mode.state()))
  const pauseAll = async () => {
    const settled = await Promise.all([workers.pause(), pauseWatches()])
    return settled.every(Boolean)
  }
  registerModelSetup(pi, mode.notify)
  registerModeCommands(pi, mode, mode.notify)
  registerTodos(pi, mode, pauseAll)
  registerLoop(pi, mode, mode.notify, pauseAll)
  registerAuditCards(pi)
  registerState(pi, mode.notify)
}
