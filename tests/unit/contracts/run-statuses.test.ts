import { describe, expect, it } from 'vitest'
import { RUN_STATUSES as contractStatuses } from '../../../packages/contracts/src/index.ts'
import { RUN_STATUSES as modelStatuses } from '../../../src/core/model.ts'

describe('RUN_STATUSES', () => {
  it('lists the same statuses in the same order in packages/contracts and src/core/model.ts', () => {
    expect([...contractStatuses]).toEqual([...modelStatuses])
  })
})
