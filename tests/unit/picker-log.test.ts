// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const sentry = vi.hoisted(() => ({
  addBreadcrumb: vi.fn(),
  captureMessage: vi.fn(),
  logger: { info: vi.fn() },
}))
vi.mock('@sentry/react', () => sentry)

import { LOG_LIMIT } from '../../src/page/picker-log.js'

// The log buffer is module state: each test loads a fresh copy of the module so it starts empty.
let log!: typeof import('../../src/page/picker-log.js')
const logEvent: typeof log.logEvent = (name, fields) => log.logEvent(name, fields)
const pickerLog: typeof log.pickerLog = () => log.pickerLog()
const debugLogJson: typeof log.debugLogJson = (build, url) => log.debugLogJson(build, url)

beforeEach(async () => {
  vi.resetModules()
  log = await import('../../src/page/picker-log.js')
  vi.clearAllMocks()
})
afterEach(() => vi.restoreAllMocks())

describe('logEvent', () => {
  it('sends a row-churn event to Sentry.captureMessage', () => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined)
    logEvent('row-churn', { key: 'story:a#1', changes: 21, windowMs: 60_000 })
    expect(sentry.captureMessage).toHaveBeenCalledWith('row-churn', { level: 'error', extra: { key: 'story:a#1', changes: 21, windowMs: 60_000 } })
  })

  it('writes one console.info line with the [picker] prefix, the name and the fields', () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined)
    logEvent('press', { op: 'start', key: 'story:a/b#1' })
    expect(info).toHaveBeenCalledWith('[picker]', 'press', { op: 'start', key: 'story:a/b#1' })
  })

  it('keeps {at, name, fields} in the buffer', () => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined)
    logEvent('page-load', { build: 'abc' })
    const [entry] = pickerLog()
    expect(entry).toMatchObject({ name: 'page-load', fields: { build: 'abc' } })
    expect(Number.isNaN(Date.parse(entry?.at ?? ''))).toBe(false)
  })

  it('keeps only the last 1000 entries', () => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined)
    for (let i = 0; i < LOG_LIMIT + 5; i += 1) logEvent('tick', { i })
    const log = pickerLog()
    expect(log).toHaveLength(LOG_LIMIT)
    expect(log[0]?.fields.i).toBe(5)
    expect(log.at(-1)?.fields.i).toBe(LOG_LIMIT + 4)
  })

  it('adds a Sentry breadcrumb and a Sentry log line', () => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined)
    logEvent('rows-applied', { added: 2 })
    expect(sentry.addBreadcrumb).toHaveBeenCalledWith(expect.objectContaining({ category: 'picker', message: 'rows-applied', data: { added: 2 } }))
    expect(sentry.logger.info).toHaveBeenCalledWith('rows-applied', { added: 2 })
    expect(sentry.captureMessage).not.toHaveBeenCalled()
  })

  it.each(['press-failed', 'request-failed'])('sends %s to Sentry.captureMessage with the fields as extra', (name) => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined)
    logEvent(name, { requestId: 'r1' })
    expect(sentry.captureMessage).toHaveBeenCalledWith(name, expect.objectContaining({ extra: { requestId: 'r1' } }))
  })

  it('sends the unanswered banner to captureMessage and no other banner', () => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined)
    logEvent('banner-shown', { banner: 'error' })
    expect(sentry.captureMessage).not.toHaveBeenCalled()
    logEvent('banner-shown', { banner: 'unanswered' })
    expect(sentry.captureMessage).toHaveBeenCalledWith('banner-shown', expect.objectContaining({ extra: { banner: 'unanswered' } }))
  })

  it('drops token, cookie and authorization fields', () => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined)
    logEvent('request', { path: '/api/x', token: 'secret', Authorization: 'Bearer x', cookie: 'c=1' })
    expect(pickerLog()[0]?.fields).toEqual({ path: '/api/x' })
  })

  it('does not throw when Sentry throws', () => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined)
    sentry.addBreadcrumb.mockImplementationOnce(() => {
      throw new Error('sdk down')
    })
    expect(() => logEvent('press', {})).not.toThrow()
    expect(pickerLog()).toHaveLength(1)
  })
})

describe('debugLogJson', () => {
  it('holds the build id, the page URL and the entries', () => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined)
    logEvent('page-load', {})
    const parsed = JSON.parse(debugLogJson('abc1234', 'https://hub.example/'))
    expect(parsed).toMatchObject({ build: 'abc1234', url: 'https://hub.example/' })
    expect(parsed.entries).toHaveLength(1)
  })
})
