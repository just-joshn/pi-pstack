import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'

import { backgroundWorkers, registerBackground } from './internal/background.ts'
import { registerDelegation } from './internal/delegate.ts'
import { busyPaths, registerWorktrees } from './internal/worktrees.ts'
import type { WorkerWidgetEntry } from './ui.ts'

export function createWorkers(pi: ExtensionAPI) {
  const active = busyPaths()
  const background = backgroundWorkers()
  registerBackground(pi, background, active)
  registerWorktrees(pi, active)
  registerDelegation(pi, active, background)
  return {
    pause: () => background.pause(),
    summary: (): readonly WorkerWidgetEntry[] => background.summary()
  }
}
