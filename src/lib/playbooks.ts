import { join } from 'node:path'

import steps from './playbook-steps.json' with { type: 'json' }
import { packageFile, packageRoot, potetoFileContext } from './resources.ts'

const catalog: Record<string, readonly string[]> = steps

export const playbookRoutes: readonly string[] = Object.keys(catalog)
export const hasPlaybook = (route: string) => Object.hasOwn(catalog, route)
export const playbookSteps = (route: string): readonly string[] | undefined =>
  hasPlaybook(route) ? catalog[route] : undefined

export async function readPlaybook(route: string) {
  if (!hasPlaybook(route)) throw new Error(`Unknown playbook: ${route}`)
  const path = `skills/poteto-mode/playbooks/${route}.md`
  return { location: potetoFileContext(join(packageRoot, path)), instructions: await packageFile(path) }
}

const LEAD_CHARS = 60
let marks: Promise<{ heading: string; lead: string }[]> | undefined

async function playbookMarks() {
  marks ??= Promise.all(
    playbookRoutes.map(async (route) => {
      const [heading = '', ...rest] = (await readPlaybook(route)).instructions.split('\n')
      return { heading, lead: rest.find((line) => line.trim())?.slice(0, LEAD_CHARS) ?? '' }
    })
  ).catch((error: unknown) => {
    marks = undefined
    throw error
  })
  return marks
}

export async function showsPlaybook(text: string) {
  return (await playbookMarks()).some(({ heading, lead }) => text.includes(heading) && text.includes(lead))
}
