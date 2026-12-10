import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { registerReadonlyGate } from '../src/readonly-gate.ts'

/** Loaded with `-e` into read-only `pstack_task` children only; not a package entry point. */
export default function pstackReadonlyGate(pi: ExtensionAPI): void {
  registerReadonlyGate(pi)
}
