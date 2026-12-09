import { describe, expect, it } from 'vitest'
import { CONFIG_FAULT_PAUSE_MS, failureCodeSince, isConfigFault, pausedRepos } from '../../src/launch/config-fault.js'
import type { LaunchRecord } from '../../src/core/model.js'

// docketship#1686: which launch failures are config faults, and which repos the bridge holds launches back from.
const DISABLED = 'T3 RPC call to http://127.0.0.1:3773 failed: OrchestrationV2ThreadLaunchError: Provider instance "claudeAgent" is disabled for project 329270a7-bc42-4ef4-a630-c9755b6692bd.'
const NOW = Date.parse('2026-11-03T12:00:00Z')
const at = (minutesAgo: number): string => new Date(NOW - minutesAgo * 60_000).toISOString()

const launch = (over: Partial<LaunchRecord>): LaunchRecord => ({
  threadId: 't', subjectKey: 'pr:Example-Org/example-app#1', kind: 'fix', createdAt: at(1), attempts: 1, attemptedAt: at(1), errorCode: 't3-rejected', errorText: DISABLED, dismissedAt: null, ...over,
}) as LaunchRecord

describe('isConfigFault', () => {
  it.each(['t3-rejected', 't3-unreachable', 'no-project', 'config-blocked'])('%s is a config fault', (code) => expect(isConfigFault(code)).toBe(true))
  it.each(['worktree', 'not-listed', null, undefined])('%s is not', (code) => expect(isConfigFault(code)).toBe(false))
})

describe('failureCodeSince', () => {
  it('reads the newest failed launch of the subject and kind that was attempted at or after `since`', () => {
    const launches = [launch({ threadId: 'a', attemptedAt: at(5), errorCode: 'worktree' }), launch({ threadId: 'b', attemptedAt: at(2), errorCode: 'no-project' })]
    expect(failureCodeSince(launches, 'pr:Example-Org/example-app#1', 'fix', NOW - 10 * 60_000)).toBe('no-project')
    expect(failureCodeSince(launches, 'pr:Example-Org/example-app#1', 'fix', NOW - 1 * 60_000)).toBeNull()
    expect(failureCodeSince(launches, 'pr:Example-Org/example-app#2', 'fix', 0)).toBeNull()
    expect(failureCodeSince(launches, 'pr:Example-Org/example-app#1', 'start', 0)).toBeNull()
  })
})

describe('pausedRepos', () => {
  it('names a repo whose launch T3 refused for a disabled provider in the last 30 minutes', () => {
    expect(pausedRepos([launch({})], NOW)).toEqual([{ repo: 'Example-Org/example-app', since: at(1), until: new Date(NOW - 60_000 + CONFIG_FAULT_PAUSE_MS).toISOString(), text: DISABLED }])
  })
  it('lifts the pause 30 minutes after the newest refusal', () => {
    expect(pausedRepos([launch({ attemptedAt: at(29) })], NOW)).toHaveLength(1)
    expect(pausedRepos([launch({ attemptedAt: at(31) })], NOW)).toEqual([])
  })
  it('ignores a failure that is not a disabled-provider rejection, and a launch that has not failed', () => {
    expect(pausedRepos([launch({ errorText: 'git said no', errorCode: 'worktree' }), launch({ errorCode: null, errorText: null })], NOW)).toEqual([])
  })
  it('keeps a dismissed refusal paused, since dismissing a row does not enable the provider', () => {
    expect(pausedRepos([launch({ dismissedAt: at(0) })], NOW)).toHaveLength(1)
  })
  it('reads no subject or time of a launch that did not fail (#2787: the launch runner reads every launch on every pass)', () => {
    const unread = (field: string) => () => {
      throw new Error(`read ${field}`)
    }
    const ok = Object.defineProperties({ ...launch({ errorCode: null, errorText: null }) }, { subjectKey: { get: unread('subjectKey') }, attemptedAt: { get: unread('attemptedAt') } }) as LaunchRecord
    expect(pausedRepos([ok, launch({})], NOW).map((p) => p.repo)).toEqual(['Example-Org/example-app'])
  })
  it('names each repo once, whatever the number of refused launches', () => {
    const refused = [launch({ threadId: 'a', attemptedAt: at(3) }), launch({ threadId: 'b', attemptedAt: at(1) }), launch({ threadId: 'c', subjectKey: 'story:acme/widgets#4', attemptedAt: at(2) })]
    expect(pausedRepos(refused, NOW).map((p) => [p.repo, p.since])).toEqual([['Example-Org/example-app', at(1)], ['acme/widgets', at(2)]])
  })
})

