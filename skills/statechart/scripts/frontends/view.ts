import { type CheckedView, checked, isFunction, isPlainObject, list, type Value, type Vars } from '../ir.ts'

const MAX_INTERVAL_SIZE = 100_000

type Json = boolean | number | string | Json[] | { [key: string]: Json }

const projected = new WeakMap<object, Json>()

export const json = (v: Value): Json => {
  if (typeof v !== 'object') return v
  if (v.kind === 'model') return v.name
  let j = projected.get(v)
  if (j === undefined) {
    if (v.kind === 'interval') {
      const size = v.hi - v.lo + 1
      if (v.hi >= v.lo && (!Number.isSafeInteger(v.lo) || !Number.isSafeInteger(v.hi) || size > MAX_INTERVAL_SIZE)) {
        throw new Error(
          `Interval ${v.lo}..${v.hi} has ${size} elements, exceeding the ${MAX_INTERVAL_SIZE}-element limit for view projection.`
        )
      }
      const members: Json[] = []
      for (let k = v.lo; k <= v.hi; k++) members.push(k)
      j = members
    } else if (v.kind === 'set') {
      const members: Json[] = []
      for (const m of v.members) members.push(json(m))
      j = members
    } else {
      const fields: [string, Json][] = []
      for (const [i, key] of v.keys.entries()) {
        const value = v.values[i]
        if (value === undefined) continue
        const k = json(key)
        fields.push([typeof k === 'object' ? JSON.stringify(k) : String(k), json(value)])
      }
      j = Object.fromEntries(fields)
    }
    projected.set(v, j)
  }
  return j
}

const projectedVars = new WeakMap<Vars, { [name: string]: Json }>()

const jsonVars = (vars: Vars) => {
  let j = projectedVars.get(vars)
  if (j === undefined) {
    const fields: [string, Json][] = []
    for (const [name, v] of Object.entries(vars)) fields.push([name, json(v)])
    j = Object.fromEntries(fields)
    projectedVars.set(vars, j)
  }
  return j
}

const THEME_COLORS = ['blue', 'orange', 'purple', 'yellow', 'teal', 'tan', 'pink']

const VIEW_EXPORTS = ['state', 'step', 'group', 'colors', 'title']

type Inspect = (value: unknown, options: { breakLength: number }) => string

export function checkView(view: { readonly [name: string]: unknown }, inspect: Inspect): CheckedView {
  const literal = (v: unknown) => (typeof v === 'string' ? JSON.stringify(v) : inspect(v, { breakLength: Infinity }))
  const extra: string[] = []
  for (const name of Object.keys(view)) if (!VIEW_EXPORTS.includes(name)) extra.push(name)
  if (extra.length)
    throw new Error(
      `The view exports ${list(extra)}, which the command does not read. Export only ${list(VIEW_EXPORTS)}.`
    )
  const wrong: string[] = []
  const pick = <T>(name: string, kind: string, fits: (v: unknown) => v is T) => {
    const v = view[name]
    if (v === undefined || fits(v)) return v
    wrong.push(`${name} must be ${kind}`)
    return undefined
  }
  const state = pick('state', 'a function', isFunction)
  const step = pick('step', 'a function', isFunction)
  const group = pick('group', 'a function', isFunction)
  const exported = pick('colors', 'a plain object', isPlainObject)
  const title = pick('title', 'a string', (v): v is string => typeof v === 'string')
  if (wrong.length) throw new Error(`The view's ${list(wrong)}.`)
  if (group !== undefined && exported === undefined)
    throw new Error('The view exports group() but no colors. Give each group a color in colors.')
  const colors: { [group: string]: string } = Object.create(null)
  const bad: string[] = []
  for (const [name, color] of Object.entries(exported ?? {})) {
    if (typeof color === 'string' && THEME_COLORS.includes(color)) colors[name] = color
    else bad.push(`${JSON.stringify(name)} the color ${literal(color)}`)
  }
  if (bad.length) throw new Error(`The view's colors give ${list(bad)}. Give each group ${list(THEME_COLORS, 'or')}.`)
  const named =
    group &&
    ((vars: Vars) => {
      const g = group(jsonVars(vars))
      if (g !== undefined && !Object.hasOwn(colors, typeof g === 'symbol' ? g : String(g)))
        throw new Error(
          `The view's group() returned ${literal(g)}, which colors does not name. Give each group a color in colors.`
        )
      return g
    })
  return {
    ...(state && { state: (vars: Vars) => state(jsonVars(vars)) }),
    ...(step && {
      step: (action: string, from: Vars, to: Vars) => step(action, jsonVars(from), jsonVars(to))
    }),
    ...(named && { group: named }),
    colors,
    ...(title === undefined ? {} : { title }),
    [checked]: true
  }
}
