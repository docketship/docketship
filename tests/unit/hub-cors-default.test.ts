// #4128: the hub's CORS default named the deleted bridge's port 8974. With no `DOCKETSHIP_HUB_CORS_ORIGINS`, the hub answers no origin.
import { describe, expect, it } from 'vitest'
import { corsOriginsOf } from '../../packages/hub/src/serve-live.ts'

describe('corsOriginsOf', () => {
  it('answers no origin when the variable is unset or blank', () => {
    expect(corsOriginsOf(undefined)).toEqual([])
    expect(corsOriginsOf('  ')).toEqual([])
  })

  it('answers no origin on port 8974 by default', () => {
    expect(corsOriginsOf(undefined).filter((origin) => origin.endsWith(':8974'))).toEqual([])
  })

  it('replaces the default with the listed origins, trimmed', () => {
    expect(corsOriginsOf(' https://a.example.com , ,https://b.example.com')).toEqual(['https://a.example.com', 'https://b.example.com'])
  })
})
