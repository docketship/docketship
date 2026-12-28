/** The total for `quantity` items at `unitCents`, in cents. */
export function total(unitCents, quantity) {
  return unitCents * quantity
}

/** `cents` as a dollar string, e.g. 1250 -> "$12.50". */
export function format(cents) {
  return `$${(cents / 100).toFixed(2)}`
}
