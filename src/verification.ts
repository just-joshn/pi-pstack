import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'

import { registerForge } from './internal/forge.ts'
import { registerWatchPr } from './internal/pr-watch.ts'
import type { Plan } from './lib/state.ts'

export function registerVerification(pi: ExtensionAPI, activePlan: () => Plan | null) {
  const pauseWatches = registerWatchPr(pi, { currentRunId: () => activePlan()?.runId })
  registerForge(pi, activePlan)
  return pauseWatches
}
