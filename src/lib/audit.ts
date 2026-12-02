export const DECISION_ENTRY = 'pstack.decision'
export const VERDICT_ENTRY = 'pstack.verdict'
export const AUTHORIZATION_ENTRY = 'pstack.authorization'
export const DECISION_CARD_LIMIT = 220

export interface ShipTargetRef {
  readonly number: number
  readonly head: string
  readonly url: string
}

export type AuthorizationEntry =
  | { readonly action: 'start-run'; readonly route: string; readonly runId: string; readonly goal: string }
  | { readonly action: 'resume-run'; readonly route: string; readonly runId: string; readonly goal: string }
  | {
      readonly action: 'start-loop'
      readonly seconds: number
      readonly max: number | null
      readonly predicate: string
    }
  | {
      readonly action: 'ship'
      readonly runId: string
      readonly base: string
      readonly targets: readonly ShipTargetRef[]
    }
  | {
      readonly action: 'mcp-worker'
      readonly servers: readonly { readonly name: string; readonly sha256: string }[]
    }
  | {
      readonly action: 'remove-worktree'
      readonly path: string
      readonly head: string
      readonly target: string
      readonly base: string
      readonly ignored: number
    }
