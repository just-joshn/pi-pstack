export const { n3, n4, n5, n6, n7, n8, n9 } = { n3: 3, n4: 4, n5: 5, n6: 6, n7: 7, n8: 8, n9: 9 }

export const at = <T>(items: readonly T[], index: number): T => {
  const item = items[index]
  if (item === undefined) throw new Error(`expected an element at ${index} of ${items.length}`)
  return item
}

export const need = <T>(value: T | undefined): T => {
  if (value === undefined) throw new Error('expected a value')
  return value
}
