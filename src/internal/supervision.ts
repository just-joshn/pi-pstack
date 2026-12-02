import { realpath } from 'node:fs/promises'

import type { ExtensionContext } from '@earendil-works/pi-coding-agent'

import { AUTHORIZATION_ENTRY } from '../lib/audit.ts'
import { activePlan, type Plan, type State } from '../lib/state.ts'
import { errorMessage, isRecord } from '../lib/validation.ts'

const SQLITE_BUSY = 5

export function hasAutopilotGrant(ctx: ExtensionContext, plan: Plan | null): plan is Plan {
  if (plan?.phase !== 'active' || plan.route !== 'autopilot-full') return false
  return ctx.sessionManager.getBranch().some((entry) => {
    if (entry.type !== 'custom' || entry.customType !== AUTHORIZATION_ENTRY) return false
    const data: unknown = entry.data
    return isRecord(data) && data.action === 'start-run' && data.route === plan.route && data.runId === plan.runId
  })
}

async function claimRoot(sessionPath: string) {
  const path = await realpath(sessionPath)
  // Load SQLite only for an authorized RPC root. The file lock is released on process exit.
  const { DatabaseSync } = await import('node:sqlite')
  const lock = new DatabaseSync(`${path}.pstack-root.sqlite`)
  try {
    lock.exec('BEGIN IMMEDIATE')
  } catch (error) {
    lock.close()
    throw error
  }
  return () => lock.close()
}

export function rootSupervisor() {
  let owned: { runId: string; release: () => void } | undefined
  let epoch = 0
  return {
    owns: (ctx: ExtensionContext, plan: Plan | null) =>
      ctx.mode === 'rpc' && owned !== undefined && plan?.phase === 'active' && plan.runId === owned.runId,
    async restore(ctx: ExtensionContext, state: State) {
      const plan = activePlan(state)
      const { wake } = state
      if (
        ctx.mode !== 'rpc' ||
        !hasAutopilotGrant(ctx, plan) ||
        process.env.PSTACK_SUPERVISE_RUN !== plan.runId ||
        !wake?.running ||
        wake.max !== null ||
        wake.runId !== plan.runId
      )
        return undefined
      const path = ctx.sessionManager.getSessionFile()
      if (!path) return undefined
      if (owned?.runId === plan.runId) return wake
      const pending = epoch
      try {
        const release = await claimRoot(path)
        if (pending !== epoch || owned) {
          release()
          return undefined
        }
        owned = { runId: plan.runId, release }
        return wake
      } catch (error) {
        if (pending === epoch && ctx.hasUI) {
          const hint =
            isRecord(error) && error.errcode === SQLITE_BUSY
              ? 'Another host already owns this session.'
              : `Could not lock the session file: ${errorMessage(error)}`
          ctx.ui.notify(`Autopilot supervision did not acquire the session. ${hint}`, 'warning')
        }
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
