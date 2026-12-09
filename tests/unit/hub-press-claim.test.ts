// docketship#5321: the hub claims a queued press while it launches it. A launch may take two steps at the launch wait, so the claim has to outlast them, or a cancel reports success for a thread that still starts.
import { describe, expect, it } from 'vitest'
import { createRowWrites } from '../../packages/hub/src/row-writes.ts'
import { LAUNCH_COMMAND_TIMEOUT_MS } from '../../packages/hub/src/agent-link.ts'
import { createMemoryStateStore } from '../../src/state/memory-state-store.js'

describe('the claim on a queued press', () => {
  it('still refuses a cancel while a launch of two full steps is running', async () => {
    const clock = { ms: 0 }
    const writes = createRowWrites({ store: createMemoryStateStore(() => clock.ms), now: () => new Date(clock.ms), warn: () => undefined, host: 'hub-host' })
    let finish: () => void = () => undefined
    let started: () => void = () => undefined
    const running = new Promise<void>((resolve) => { started = resolve })
    const launching = writes.withPressClaim('story:acme/app#7', () => new Promise<void>((resolve) => { finish = resolve; started() }), false)
    await running
    clock.ms = 2 * LAUNCH_COMMAND_TIMEOUT_MS
    await expect(writes.cancel('story:acme/app#7')).rejects.toThrow('is being launched')
    finish()
    await launching
  })
})
