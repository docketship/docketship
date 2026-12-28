cat > src/price.js <<'JS'
/** The total for `quantity` items at `unitCents`, in cents. */
export function total(unitCents, quantity) {
  if (quantity < 0) throw new RangeError('quantity must not be negative')
  return unitCents * quantity
}

/** `cents` as a dollar string, e.g. 1250 -> "$12.50". */
export function format(cents) {
  return `$${(cents / 100).toFixed(2)}`
}
JS
cat >> tests/price.test.js <<'JS'

test('total rejects a negative quantity', () => {
  assert.throws(() => total(250, -1), RangeError)
})
JS
