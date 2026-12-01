import { createHash } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import { createServer } from 'node:net'

import type { ExtensionContext } from '@earendil-works/pi-coding-agent'

import { exhaustedWake, type Plan, ROOT_WAKE_SECONDS, type State } from './state.ts'
import { isRecord } from './validation.ts'

const LOCK_PORT_BASE = 49_152
const LOCK_PORT_SPAN = 16_384

function requestedRoot(ctx: ExtensionContext, plan: Plan | null) {
  if (ctx.mode !== 'rpc' || plan?.phase !== 'active' || plan.route !== 'autopilot-full') return undefined
  if (process.env.PSTACK_SUPERVISE_RUN !== plan.runId) return undefined
  const path = ctx.sessionManager.getSessionFile()
  if (!path) return undefined
  const granted = ctx.sessionManager.getBranch().some((entry) => {
    if (entry.type !== 'custom' || entry.customType !== 'pstack.authorization') return false
    const data: unknown = entry.data
    return isRecord(data) && data.action === 'start-run' && data.route === plan.route && data.runId === plan.runId
  })
  return granted ? { path, runId: plan.runId } : undefined
}

async function claimRoot(sessionPath: string) {
  const hash = createHash('sha256')
    .update(await realpath(sessionPath))
    .digest()
  const port = LOCK_PORT_BASE + (hash.readUInt16BE(0) % LOCK_PORT_SPAN)
  const server = createServer((socket) => socket.destroy())
  await new Promise<void>((ready, reject) => {
    server.once('error', reject)
    server.listen({ port, host: '127.0.0.1', exclusive: true }, ready)
  })
  server.unref()
  return () => {
    server.close()
  }
}

export function rootSupervisor() {
  let owned: { runId: string; release: () => void } | undefined
  let epoch = 0
  return {
    owns: (ctx: ExtensionContext, plan: Plan | null) =>
      ctx.mode === 'rpc' && owned !== undefined && plan?.phase === 'active' && plan.runId === owned.runId,
    async restore(ctx: ExtensionContext, { plan, wake }: State) {
      const root = requestedRoot(ctx, plan)
      if (!root || !wake?.running || wake.seconds !== ROOT_WAKE_SECONDS || exhaustedWake(wake)) return undefined
      const pending = epoch
      try {
        const release = await claimRoot(root.path)
        if (pending !== epoch) {
          release()
          return undefined
        }
        owned = { runId: root.runId, release }
        return wake
      } catch {
        if (ctx.hasUI)
          ctx.ui.notify(
            'Autopilot supervision did not acquire the session. Close other hosts before retrying.',
            'warning'
          )
        return undefined
      }
    },
    release() {
      epoch++
      owned?.release()
      owned = undefined
    }
  }
}
