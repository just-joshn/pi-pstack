/** Fail-fast guards for command-line scripts, which run outside a test runner. */

export function ensure(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

export function ensureEqual(actual: unknown, expected: unknown, message: string): void {
  if (!Object.is(actual, expected)) {
    throw new Error(`${message} (expected ${String(expected)}, received ${String(actual)})`)
  }
}
