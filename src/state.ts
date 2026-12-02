import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'

import { registerRecords } from './internal/records.ts'
import type { Notify } from './internal/support.ts'

export { activePlan } from './lib/state.ts'

export function registerState(pi: ExtensionAPI, notify: Notify) {
  registerRecords(pi, notify)
}
