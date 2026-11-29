import { Type } from 'typebox'
import { expect, test } from 'vitest'

import { checkedPayload } from './checked-payload.ts'
import { audits, created, removed } from './repo.ts'

const schema = Type.Object({ name: Type.String(), count: Type.Number() })

test('returns a matching payload with its schema type', () => {
  const value: unknown = { name: 'entry', count: 2 }
  expect(checkedPayload(schema, value)).toStrictEqual({ name: 'entry', count: 2 })
})

test('rejects payloads with missing or invalid fields', () => {
  expect(() => checkedPayload(schema, { name: 'entry' })).toThrow('Payload does not match the expected schema')
  expect(() => checkedPayload(schema, { name: 'entry', count: '2' })).toThrow(
    'Payload does not match the expected schema'
  )
})

test('repository result readers reject invalid payloads and preserve fulfilled audits', () => {
  const response = (value: unknown) => ({ content: [{ type: 'text', text: JSON.stringify(value) }] })
  const audit = {
    path: '/tmp/tree',
    bare: false,
    prunable: false,
    merged: null,
    dirty: true,
    ignored: 0,
    activeWorker: false
  }
  expect(created(response({ path: '/tmp/tree', base: 'main' }))).toStrictEqual({ path: '/tmp/tree', base: 'main' })
  expect(removed(response({ removed: '/tmp/tree' }))).toBe('/tmp/tree')
  expect(
    audits(
      response([
        { status: 'fulfilled', value: audit },
        { status: 'rejected', reason: 'failure' }
      ])
    )
  ).toStrictEqual([audit])
  expect(() => created(response({ path: '/tmp/tree' }))).toThrow()
  expect(() => removed(response({ removed: false }))).toThrow()
  expect(() => audits(response([{ status: 'fulfilled', value: { ...audit, dirty: 'no' } }]))).toThrow()
})
