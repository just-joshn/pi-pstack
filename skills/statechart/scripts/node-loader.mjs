import { readFileSync } from 'node:fs'
import { registerHooks, stripTypeScriptTypes } from 'node:module'

const scripts = new URL('.', import.meta.url).href

// Node's default loader won't strip TypeScript inside an npm install.
export const statechartLoader = registerHooks({
  load(url, context, nextLoad) {
    if (!url.startsWith(scripts) || !url.endsWith('.ts')) return nextLoad(url, context)
    return { format: 'module', shortCircuit: true, source: stripTypeScriptTypes(readFileSync(new URL(url), 'utf8')) }
  }
})
