import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { registerAskTool } from '../src/ask.ts'
import { registerLoopCommand } from '../src/loop.ts'
import { registerModeFeature } from '../src/mode.ts'
import { registerRulesHook } from '../src/rules.ts'
import { registerSetupTool } from '../src/setup.ts'
import { registerTaskTools } from '../src/task.ts'
import { SUBAGENT_ENV } from '../src/task-runner.ts'
import { registerTodoFeature } from '../src/todo.ts'

export default function pstackPiAdaptor(pi: ExtensionAPI): void {
  const mode = registerModeFeature(pi)
  registerRulesHook(pi, mode)
  registerTodoFeature(pi)
  registerAskTool(pi)
  registerSetupTool(pi)
  registerLoopCommand(pi)
  // Subagents never delegate further, as in Claude Code, where a subagent has no Agent tool.
  if (process.env[SUBAGENT_ENV] !== '1') registerTaskTools(pi)
}
