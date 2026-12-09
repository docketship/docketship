// docketship#5123: the relay's live state, as `GET /api/system/health` serves it.
import { describe, expect, it } from 'vitest'
import { createRelayHealth } from '../../src/github-app/relay-health.js'
import type { Delivery, DeliverySink } from '../../src/producer/runtime/deliveries.js'

const START = Date.parse('2026-12-02T12:00:00.000Z')
const at = (seconds: number): string => new Date(START + seconds * 1000).toISOString()
const SESSION = '/home/me/.config/t3-work-picker/hub-relay-session'

const relay = (configured = true) => {
  const clock = { at: START }
  const health = createRelayHealth({ configured, sessionPath: configured ? SESSION : null, now: () => clock.at })
  const tick = (seconds: number): void => void (clock.at = START + seconds * 1000)
  return { health, tick }
}

describe('createRelayHealth', () => {
  it('reads off, with nothing recorded and no reason, when no relay is configured', () => {
    const { health } = relay(false)
    expect(health.status()).toEqual({ configured: false, status: 'off', connected: false, connectedAt: null, lastDeliveryAt: null, deliveries: 0, repos: [], sessionPath: null, reason: null })
  })

  it('reads down with a reason when a configured relay has not connected yet', () => {
    const { health } = relay()
    expect(health.status()).toEqual({ configured: true, status: 'down', connected: false, connectedAt: null, lastDeliveryAt: null, deliveries: 0, repos: [], sessionPath: SESSION, reason: 'the relay has not connected since the hub started' })
  })

  it('reads up with the covered repos and the connect time after a ready frame', () => {
    const { health, tick } = relay()
    tick(5)
    health.connected(['owner/repo', 'owner/other'])
    expect(health.status()).toEqual({ configured: true, status: 'up', connected: true, connectedAt: at(5), lastDeliveryAt: null, deliveries: 0, repos: ['owner/repo', 'owner/other'], sessionPath: SESSION, reason: null })
  })

  it('keeps the first connect time when a later ready frame changes the repos', () => {
    const { health, tick } = relay()
    health.connected(['owner/repo'])
    tick(60)
    health.connected(['owner/repo', 'owner/new'])
    expect(health.status()).toMatchObject({ connectedAt: at(0), repos: ['owner/repo', 'owner/new'] })
  })

  it('stays up with no repos when a ready frame names none', () => {
    const { health } = relay()
    health.connected([])
    expect(health.status()).toMatchObject({ status: 'up', connected: true, repos: [], reason: null })
  })

  it('records the time and count of deliveries, and stays up a day after the last one', () => {
    const { health, tick } = relay()
    health.connected(['owner/repo'])
    tick(10)
    health.delivery()
    tick(20)
    health.delivery()
    tick(20 + 86_400)
    expect(health.status()).toMatchObject({ status: 'up', lastDeliveryAt: at(20), deliveries: 2 })
  })

  it('reads down with the close reason after a close, and keeps the last delivery', () => {
    const { health, tick } = relay()
    health.connected(['owner/repo'])
    tick(10)
    health.delivery()
    health.connected([], { reason: 'closed with code 1006' })
    expect(health.status()).toEqual({ configured: true, status: 'down', connected: false, connectedAt: null, lastDeliveryAt: at(10), deliveries: 1, repos: [], sessionPath: SESSION, reason: 'closed with code 1006' })
  })

  it('clears the reason and takes a new connect time on a reconnect', () => {
    const { health, tick } = relay()
    health.connected(['owner/repo'])
    health.connected([], { reason: 'closed with code 1006' })
    tick(30)
    health.connected(['owner/repo'])
    expect(health.status()).toMatchObject({ status: 'up', connected: true, connectedAt: at(30), reason: null })
  })

  it('records each signal before it forwards it to the wrapped sink, with the arguments unchanged', () => {
    const { health } = relay()
    const seen: unknown[] = []
    const inner: DeliverySink = {
      connected: (repos) => void seen.push(['connected', repos, health.status().status]),
      delivery: (delivery) => void seen.push(['delivery', delivery.id, health.status().deliveries]),
    }
    const sink = health.watch(inner)
    const delivery: Delivery = { id: 'g-1', repo: 'owner/repo' }
    sink.connected(['owner/repo'])
    sink.delivery(delivery)
    sink.connected([], { reason: 'closed with code 4000' })
    expect(seen).toEqual([
      ['connected', ['owner/repo'], 'up'],
      ['delivery', 'g-1', 1],
      ['connected', [], 'down'],
    ])
  })
})
