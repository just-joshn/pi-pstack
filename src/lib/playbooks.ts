import { join } from 'node:path'

import steps from './playbook-steps.json' with { type: 'json' }
import { packageFile, packageRoot, potetoFileContext } from './resources.ts'

const catalog: Record<string, readonly string[]> = steps

export const playbookRoutes: readonly string[] = Object.keys(catalog)
export const hasPlaybook = (route: string) => Object.hasOwn(catalog, route)
export const playbookSteps = (route: string): readonly string[] | undefined =>
  hasPlaybook(route) ? catalog[route] : undefined

export async function readPlaybook(route: string) {
  const path = `skills/poteto-mode/playbooks/${route}.md`
  return { location: potetoFileContext(join(packageRoot, path)), instructions: await packageFile(path) }
}
