import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'

import { backgroundWorkers, registerBackground } from './background.ts'
import { registerDelegation } from './delegate.ts'
import { registerForge } from './forge.ts'
import { activePlan } from './lib/state.ts'
import { registerModelSetup } from './models.ts'
import { registerPlan } from './plan.ts'
import { registerWatchPr } from './pr-watch.ts'
import { registerRecords } from './records.ts'
import { createSession } from './session.ts'
import { notifier } from './support.ts'
import { busyPaths, registerWorktrees } from './worktrees.ts'

export default function pstack(pi: ExtensionAPI) {
  const notify = notifier(pi)
  const active = busyPaths()
  const background = backgroundWorkers()
  const pauseWatches = registerWatchPr(pi)
  registerBackground(pi, background, active)
  const session = createSession(pi)
  registerModelSetup(pi, notify)
  registerPlan(pi, session, notify, async () => {
    const settled = await Promise.all([background.pause(), pauseWatches()])
    return settled.every(Boolean)
  })
  registerRecords(pi, notify)
  registerWorktrees(pi, active)
  registerDelegation(pi, active, background)
  registerForge(pi, () => activePlan(session.state()))
}
