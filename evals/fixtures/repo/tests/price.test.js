import assert from 'node:assert/strict'
import { test } from 'node:test'
import { format, total } from '../src/price.js'

test('total multiplies the unit price by the quantity', () => {
  assert.equal(total(250, 3), 750)
})

test('format renders cents as dollars', () => {
  assert.equal(format(1250), '$12.50')
})
