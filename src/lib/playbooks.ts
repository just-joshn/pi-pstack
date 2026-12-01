import { join } from 'node:path'

import steps from './playbook-steps.json' with { type: 'json' }
import { packageFile, potetoFileContext, srcDir } from './resources.ts'

type Route = keyof typeof steps
export const playbookRoutes = Object.keys(steps)
export const hasPlaybook = (route: string): route is Route => Object.hasOwn(steps, route)
export const playbookSteps = (route: string): readonly string[] | undefined =>
  hasPlaybook(route) ? steps[route] : undefined

export async function readPlaybook(route: Route) {
  const path = `skills/poteto-mode/playbooks/${route}.md`
  return { location: potetoFileContext(join(srcDir, path)), instructions: await packageFile(path) }
}
