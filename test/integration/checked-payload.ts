import type { Static, TSchema } from 'typebox'
import { Value } from 'typebox/value'

export function checkedPayload<const Schema extends TSchema>(schema: Schema, value: unknown): Static<Schema> {
  if (!Value.Check(schema, value)) throw new Error('Payload does not match the expected schema')
  return value
}
