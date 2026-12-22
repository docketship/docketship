// reqts/frame-loader.md: the wall frame's loader, the small script that picks which build of the page runs. It is driven here with a fake browser: requests, storage and a clock the test moves.
import { describe, expect, it } from 'vitest'
import { startLoader, type LoaderEnv } from '../../src/frame/page/loader.js'

interface Rig {
  tick(ms: number): void
  loaded: string[]
  waiting: string[]
  store: Record<string, string>
  drawn(): void
}

/** One page load. `store` outlives it, as localStorage does; `reloads` counts what the page asked for. */
function boot(opts: { version: () => string | null; store?: Record<string, string>; now?: number; loads?: (id: string) => boolean }): Rig & { reloads: number } {
  let now = opts.now ?? 1_000_000
  const timers: Array<{ at: number; run: () => void }> = []
  const store = opts.store ?? {}
  const rig: Rig & { reloads: number } = { loaded: [], waiting: [], store, reloads: 0, drawn: () => undefined, tick: () => undefined }
  const env: LoaderEnv = {
    now: () => now,
    later: (run, ms) => void timers.push({ at: now + ms, run }),
    version: (done) => done(opts.version()),
    load: (id, failed) => { rig.loaded.push(id); if (opts.loads?.(id) === false) failed() },
    get: (key) => store[key] ?? null,
    set: (key, value) => { if (value === null) delete store[key]; else store[key] = value },
    reload: () => void (rig.reloads += 1),
    waiting: (words) => void rig.waiting.push(words),
  }
  rig.drawn = startLoader(env)
  rig.tick = (ms) => {
    const end = now + ms
    for (;;) {
      const next = timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0]
      if (next === undefined || rig.reloads > 0) break
      timers.splice(timers.indexOf(next), 1)
      now = next.at
      next.run()
    }
    now = end
  }
  return rig
}

describe('the frame loader', () => {
  it('runs the version the server names, and remembers it once it draws', () => {
    const page = boot({ version: () => 'aaa' })
    expect(page.loaded).toEqual(['aaa'])
    expect(page.store['frame-good']).toBeUndefined()
    page.drawn()
    expect(page.store['frame-good']).toBe('aaa')
  })

  it('reloads within 15 s of a new version, even when the running page has stopped working', () => {
    let version = 'aaa'
    const page = boot({ version: () => version })
    page.tick(16_000)
    expect(page.reloads).toBe(0)
    version = 'bbb'
    page.tick(15_000)
    expect(page.reloads).toBe(1)
  })

  it('goes back to the last version that drew when a new one draws nothing for 30 s, then tries the new one again after 10 min', () => {
    const store = { 'frame-good': 'aaa' }
    const broken = boot({ version: () => 'bbb', store })
    expect(broken.loaded).toEqual(['bbb'])
    broken.tick(29_000)
    expect(broken.reloads).toBe(0)
    broken.tick(2_000)
    expect(broken.reloads).toBe(1)
    const back = boot({ version: () => 'bbb', store, now: 1_031_000 })
    expect(back.loaded).toEqual(['aaa'])
    back.drawn()
    const beat = (): void => { back.tick(5_000); back.drawn() }
    for (let i = 0; i < 100; i++) beat()
    expect(back.reloads).toBe(0)
    for (let i = 0; i < 24 && back.reloads === 0; i++) beat()
    expect(back.reloads).toBe(1)
    expect(boot({ version: () => 'bbb', store, now: 1_700_000 }).loaded).toEqual(['bbb'])
  })

  it('moves to a fixed version at once, without waiting out the broken one', () => {
    const store = { 'frame-good': 'aaa', 'frame-bad': 'bbb', 'frame-bad-at': '1000000' }
    let version = 'bbb'
    const back = boot({ version: () => version, store, now: 1_010_000 })
    expect(back.loaded).toEqual(['aaa'])
    back.drawn()
    version = 'ccc'
    back.tick(15_000)
    expect(back.reloads).toBe(1)
  })

  it('says it is waiting and asks again every 5 s while the server does not answer', () => {
    let version: string | null = null
    const page = boot({ version: () => version })
    expect(page.loaded).toEqual([])
    expect(page.waiting).toEqual(['Waiting for the frame server'])
    version = 'aaa'
    page.tick(5_000)
    expect(page.loaded).toEqual(['aaa'])
  })

  it('does not blame a version whose files did not arrive: it reloads and tries again', () => {
    const store: Record<string, string> = { 'frame-good': 'aaa' }
    const page = boot({ version: () => 'bbb', store, loads: () => false })
    page.tick(5_000)
    expect(page.reloads).toBe(1)
    expect(store['frame-bad']).toBeUndefined()
  })

  it('forgets a last good version the server no longer keeps', () => {
    const store: Record<string, string> = { 'frame-good': 'aaa', 'frame-bad': 'bbb', 'frame-bad-at': '1000000' }
    const page = boot({ version: () => 'bbb', store, now: 1_010_000, loads: () => false })
    expect(page.loaded).toEqual(['aaa'])
    page.tick(5_000)
    expect(store['frame-good']).toBeUndefined()
  })

  it('reloads a page that drew once and then stopped drawing for 2 min', () => {
    const page = boot({ version: () => 'aaa' })
    page.drawn()
    page.tick(119_000)
    expect(page.reloads).toBe(0)
    page.tick(20_000)
    expect(page.reloads).toBe(1)
  })

  it('never keeps a preview as the last good version', () => {
    const store = { 'frame-good': 'aaa' }
    const page = boot({ version: () => 'pbbb', store })
    page.drawn()
    expect(store['frame-good']).toBe('aaa')
  })
})
