// A connect error on the agent's hub socket is logged, once per distinct message per window, instead of being swallowed (Beta could not resolve the hub's name for hours with nothing in the agent log, 2026-11-07).
import { describe, expect, it } from 'vitest'
import { createWsSocketFactory } from '../../../packages/agent/src/ws-socket.ts'

const connectOnce = (factory: ReturnType<typeof createWsSocketFactory>): Promise<void> =>
  new Promise((resolve) => {
    factory('ws://127.0.0.1:1/agent-link', { onOpen: () => undefined, onMessage: () => undefined, onClose: () => resolve() })
  })

describe('the agent socket factory', () => {
  it('logs a connect error with its message', async () => {
    const lines: string[] = []
    await connectOnce(createWsSocketFactory(undefined, (line) => lines.push(line)))
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatch(/hub socket error: .*ECONNREFUSED/)
  })

  it('logs the same error once per window, and again after it', async () => {
    const lines: string[] = []
    let now = 0
    const factory = createWsSocketFactory(undefined, (line) => lines.push(line), { now: () => now, windowMs: 1000 })
    await connectOnce(factory)
    await connectOnce(factory)
    expect(lines).toHaveLength(1)
    now = 1001
    await connectOnce(factory)
    expect(lines).toHaveLength(2)
  })
})
