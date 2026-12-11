import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { registerDelegation } from '../src/delegation.ts'
import { registerHeartbeat } from '../src/heartbeat.ts'
import { registerSessionTools } from '../src/sessions.ts'
import { registerSetup } from '../src/setup.ts'
import { registerWorkflow, registerWorkflowTools } from '../src/workflow.ts'

export default function pstack(pi: ExtensionAPI): void {
  registerWorkflow(pi)
  registerWorkflowTools(pi)
  registerSetup(pi)
  registerDelegation(pi)
  registerHeartbeat(pi)
  registerSessionTools(pi)
}
