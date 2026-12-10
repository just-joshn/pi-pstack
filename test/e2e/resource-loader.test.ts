import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DefaultResourceLoader } from '@earendil-works/pi-coding-agent'
import { describe, expect, it } from 'vitest'
import { ROOT } from '../helpers/pi-runtime.ts'

const MANIFEST_SKILLS = 63

describe('real Pi resource loader', () => {
  it('[CC-DIST-DISCOVERY][SH-TEAMKIT] loads the extension and discovers every distributed skill with no diagnostics', async () => {
    const agentDir = await mkdtemp(join(tmpdir(), 'pstack-loader-'))
    try {
      const loader = new DefaultResourceLoader({
        cwd: ROOT,
        agentDir,
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        additionalExtensionPaths: [join(ROOT, 'extensions', 'pstack-pi-adaptor.ts')],
        additionalSkillPaths: [join(ROOT, 'skills')]
      })
      await loader.reload()
      const { extensions, errors } = loader.getExtensions()
      expect(errors).toEqual([])
      expect([...(extensions[0]?.tools.keys() ?? [])].sort()).toEqual([
        'pstack_ask',
        'pstack_models',
        'pstack_task',
        'pstack_task_status',
        'pstack_todo'
      ])
      expect([...(extensions[0]?.commands.keys() ?? [])].sort()).toEqual(['loop', 'poteto-mode', 'pstack-todos'])
      const { skills, diagnostics } = loader.getSkills()
      expect(diagnostics).toEqual([])
      expect(skills).toHaveLength(MANIFEST_SKILLS)
      expect(skills.map((s) => s.name)).toEqual(
        expect.arrayContaining(['deslop', 'control-cli', 'control-ui', 'poteto-mode'])
      )
    } finally {
      await rm(agentDir, { recursive: true, force: true })
    }
  })
})
