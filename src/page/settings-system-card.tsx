import type { JSX } from 'react'
import type { PageHealth } from '../core/page-rows-types.js'
import { browserNow } from '../adapters/browser.js'
import { NO_RELAY_NOTICE } from '../onboard/relay-notice.js'
import { ago } from './settings-sessions-card.js'
import { CARD, type Discuss } from './v2/settings-v2-general.js'
import { Panel, st } from './v2/frame.js'
import { Fail, Head, Row, Tag, Warn } from './v2/settings-v2-parts.js'

type RowStatus = 'up' | 'degraded' | 'down' | 'off' | 'unknown'

/** One row of the card: a status word, the facts that go with it, and the reason when the status is not healthy. */
interface SystemRow {
  name: 'State store' | 'Relay' | 'Machines'
  status: RowStatus
  /** The word beside the name: `up`, `connected`, `closed`, `off`. */
  word: string
  facts: string[]
  reasons: string[]
}

/** `48 GB free`, `300 MB free`: decimal units, whole numbers. */
function freeText(bytes: number): string {
  return bytes >= 1e9 ? `${Math.round(bytes / 1e9)} GB free` : `${Math.round(bytes / 1e6)} MB free`
}

/** The last segment of a path: the store row names the file and never its folders. */
function lastSegment(path: string): string {
  return path.split(/[\\/]/).filter((part) => part !== '').pop() ?? path
}

function storeRow(store: PageHealth['store'], now: string): SystemRow {
  if (store === null) return { name: 'State store', status: 'unknown', word: 'unknown', facts: ['not reported by this hub'], reasons: [] }
  const facts = [store.path === null ? store.backend : `${store.backend} (${lastSegment(store.path)})`]
  if (store.latencyMs !== null) facts.push(`${store.latencyMs} ms`)
  if (store.lastWriteAt !== null) facts.push(`written ${ago(store.lastWriteAt, now)}`)
  if (store.freeBytes !== null) facts.push(freeText(store.freeBytes))
  return { name: 'State store', status: store.status, word: store.status, facts, reasons: store.status !== 'up' && store.reason !== null ? [store.reason] : [] }
}

function relayRow(relay: PageHealth['relay'], now: string): SystemRow {
  if (relay === null) return { name: 'Relay', status: 'unknown', word: 'unknown', facts: ['not reported by this hub'], reasons: [] }
  if (relay.status === 'off') return { name: 'Relay', status: 'off', word: 'off', facts: [NO_RELAY_NOTICE], reasons: [] }
  const repos = relay.repos.length === 0 ? 'no repos covered' : relay.repos.join(', ')
  const facts = relay.status === 'up' ? [repos] : []
  facts.push(relay.lastDeliveryAt === null ? 'no delivery since the hub started' : `last delivery ${ago(relay.lastDeliveryAt, now)}`)
  return { name: 'Relay', status: relay.status, word: relay.status === 'up' ? 'connected' : 'closed', facts, reasons: relay.status === 'down' && relay.reason !== null ? [relay.reason] : [] }
}

function machinesRow(health: Pick<PageHealth, 'environmentLabels' | 'unreachable'>): SystemRow {
  const silent = new Set(health.unreachable.map((m) => m.id))
  const reporting = Object.entries(health.environmentLabels).filter(([id]) => !silent.has(id)).map(([, label]) => label)
  const facts = reporting.length === 0 && health.unreachable.length === 0 ? ['no other machine is configured'] : reporting.length === 0 ? [] : [`${reporting.join(', ')} reporting`]
  const reasons = health.unreachable.map((m) => `${m.label}: ${m.reason}`)
  return { name: 'Machines', status: reasons.length > 0 ? 'down' : 'up', word: reasons.length > 0 ? `${reasons.length} unreachable` : 'up', facts, reasons }
}

/** The three rows of the System card from the hub's health. */
function systemRows(health: PageHealth, now: string): SystemRow[] {
  return [storeRow(health.store, now), relayRow(health.relay, now), machinesRow(health)]
}

const TAG: Record<RowStatus, { on?: boolean; amber?: boolean }> = {
  up: { on: true },
  degraded: { amber: true },
  down: { amber: true },
  off: {},
  unknown: {},
}

/** docketship#5126: the state store, the relay and the machines as the hub's `system/health` reports them, drawn like the other General cards of the v2 Settings page. `health` is what the page read once on mount; the card shows when the hub checked and has no button. */
export function SystemCard({ health, error, discuss }: { health: PageHealth | null; error: string | null; discuss: Discuss }): JSX.Element {
  const now = new Date(browserNow()).toISOString()
  return (
    <Panel id="system" label="System" title="System" style={CARD} onDiscuss={discuss}>
      {(bubble) => (
        <>
          <Head bubble={bubble} title="SYSTEM" side={health === null ? undefined : <span style={st('text-transform: uppercase')}>{`checked ${ago(health.asOf, now)}`}</span>} />
          <Fail text={error} />
          {health === null ? null : (
            <div role="list" style={st('margin-top: 8px')}>
              {systemRows(health, now).map((r, i) => (
                <div key={r.name} role="listitem" aria-label={r.name} data-status={r.status}>
                  <Row first={i === 0} title={r.name} note={r.facts.length === 0 ? undefined : r.facts.join(' · ')}>
                    <Tag {...TAG[r.status]}><span style={st('text-transform: uppercase')}>{r.word}</span></Tag>
                  </Row>
                  {r.reasons.map((reason) => <Warn key={reason}>{reason}</Warn>)}
                </div>
              ))}
            </div>
          )}
        </>
      )}
    </Panel>
  )
}
