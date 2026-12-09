import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { registerAskTool } from '../src/ask.ts'
import { registerLoopCommand } from '../src/loop.ts'
import { registerModeFeature } from '../src/mode.ts'
import { registerModelsTool } from '../src/models.ts'
import { registerRulesHook } from '../src/rules.ts'
import { registerTaskTools } from '../src/task.ts'
import { registerTodoFeature } from '../src/todo.ts'

export default function pstackPiAdaptor(pi: ExtensionAPI): void {
  const mode = registerModeFeature(pi)
  registerRulesHook(pi, mode)
  registerTodoFeature(pi)
  registerAskTool(pi)
  registerModelsTool(pi)
  registerLoopCommand(pi)
  registerTaskTools(pi)
}
