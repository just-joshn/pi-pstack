/** Small integers that tests use as goal and step ids, named so that no test carries a bare literal. */
export const { n3, n4, n5, n6, n7, n8, n9 } = { n3: 3, n4: 4, n5: 5, n6: 6, n7: 7, n8: 8, n9: 9 }

/** The element at `index`, which the test knows exists. */
export const at = <T>(items: readonly T[], index: number): T => {
  const item = items[index]
  if (item === undefined) throw new Error(`expected an element at ${index} of ${items.length}`)
  return item
}

/** A value the test knows exists. */
export const need = <T>(value: T | undefined): T => {
  if (value === undefined) throw new Error('expected a value')
  return value
}
