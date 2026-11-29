import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'

import { lookup, nativeNode, nodes, routeTriggers, slashSkills, view, views, workflowPrompt } from './lib/catalog.ts'
import { type Notify, result, stringEnum, text } from './support.ts'

const ownCommands = new Set(['setup-pstack', 'poteto-mode'])
const VIEW_PREFIX = 'view:'
const NODE_PREFIX = 'node:'

async function browse(pi: ExtensionAPI, ctx: ExtensionContext, start: string) {
  let current = start
  for (;;) {
    const v = view(current)
    const choices = [
      ...(v.parent ? [`${VIEW_PREFIX}${v.parent} (back)`] : []),
      ...v.children.map((c) => `${VIEW_PREFIX}${c}`),
      ...v.nodes.map((n) => `${NODE_PREFIX}${n.id}`),
      'Exit'
    ]
    const chosen = await ctx.ui.select(`${v.title}\n${v.caption}`, choices)
    if (!chosen || chosen === 'Exit') return
    if (chosen.startsWith(VIEW_PREFIX)) {
      current = chosen.slice(VIEW_PREFIX.length).split(' ')[0] ?? current
      continue
    }
    const n = await nativeNode(chosen.slice(NODE_PREFIX.length))
    const links = n.outgoing.map((e) => `${e.to}: ${e.label} (${e.when})`).join('\n')
    const action = await ctx.ui.select(`${n.id}: ${n.what}\n${n.when}\n${n.implementation}\n${links}`, [
      'Back',
      'Send full details to transcript'
    ])
    if (action === 'Send full details to transcript')
      pi.sendMessage({ customType: 'pstack-map', content: text(n), display: true })
  }
}

export const sendWorkflow = async (pi: ExtensionAPI, id: string, request: string) =>
  pi.sendUserMessage(await workflowPrompt(id, request), { deliverAs: 'followUp' })

export function registerCatalog(pi: ExtensionAPI, notify: Notify) {
  for (const n of slashSkills) {
    if (ownCommands.has(n.id)) continue
    pi.registerCommand(n.label.slice(1), {
      description: n.what,
      handler: async (args) => sendWorkflow(pi, n.id, args.trim())
    })
  }
  pi.registerCommand('pstack-create-skill', {
    description: 'Author a project-local Agent Skill',
    handler: async (args) => sendWorkflow(pi, 'pb-authoring-a-skill', args)
  })
  pi.registerCommand('pstack-map', {
    description: 'Browse all source map nodes, relationships and views',
    handler: async (args, ctx) => {
      const id = args.trim() || 'root'
      if (!views.has(id)) return notify(ctx, text(nodes.has(id) ? await nativeNode(id) : lookup(id)))
      if (!ctx.hasUI) return notify(ctx, text(view(id)))
      await browse(pi, ctx, id)
    }
  })
  pi.registerTool({
    name: 'pstack_catalog',
    label: 'Pstack catalog',
    description:
      'Read a skill/playbook or native implementation mapping, search the map, list routes, or inspect a view. Conditional edges are not a call sequence.',
    parameters: Type.Object({
      action: stringEnum(['node', 'routes', 'view', 'search']),
      id: Type.Optional(Type.String())
    }),
    async execute(_id, p) {
      if (p.action === 'routes') return result(routeTriggers())
      if (p.action === 'search') return result(lookup(p.id ?? ''))
      if (p.action === 'view') return result(view(p.id ?? 'root'))
      return result(await nativeNode(p.id ?? ''))
    }
  })
}
