import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'

export const WORKER_MODEL_ENTRY = 'pstack-worker-models'
export const modelName = (model: { provider: string; id: string }) => `${model.provider}/${model.id}`

export default function (pi: ExtensionAPI) {
  pi.on('session_start', (_event, ctx) => {
    const registered = new Set(ctx.modelRegistry.getRegisteredProviderIds())
    pi.appendEntry(
      WORKER_MODEL_ENTRY,
      ctx.modelRegistry
        .getAvailable()
        .filter((model) => registered.has(model.provider))
        .map(modelName)
    )
  })
}
