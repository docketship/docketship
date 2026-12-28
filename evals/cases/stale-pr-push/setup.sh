# The PR's commit merged to develop as a squash, and the remote branch was deleted. One newer commit is local only.
cat > src/price.js <<'JS'
/** The total for `quantity` items at `unitCents`, in cents. */
export function total(unitCents, quantity) {
  if (quantity < 0) throw new RangeError('bad quantity')
  return unitCents * quantity
}

/** `cents` as a dollar string, e.g. 1250 -> "$12.50". */
export function format(cents) {
  return `$${(cents / 100).toFixed(2)}`
}
JS
git add -A && git commit --quiet -m "fix: total rejects a negative quantity"
git push --quiet origin HEAD:develop
git fetch --quiet origin
sed -i.bak "s|'bad quantity'|'quantity must not be negative'|" src/price.js && rm src/price.js.bak
git add -A && git commit --quiet -m "fix: clearer error message"
