import { describe, expect, it } from 'vitest'
import { findOutboundLeaks } from '../../../src/core/outbound-leak.js'
import { fileStory, StoryFileError } from '../../../src/github-writes/story-file.js'

const NOW = new Date('2026-12-09T12:00:00.000Z')
const FAKE_KEY = 'sk-' + 'ant-' + 'a'.repeat(24)
const FAKE_GH = 'ghp' + '_' + 'A'.repeat(36)
const FAKE_TS = 'box.' + 'tail12345' + '.ts' + '.net'
const FAKE_PATH = '/' + 'Users' + '/alice/repo'
const FAKE_EMAIL = 'alice' + '@personal-domain.example'

describe('findOutboundLeaks', () => {
  it('always blocks secrets even on private repos without echoes', () => {
    expect(findOutboundLeaks(`token: ${FAKE_KEY}\nother: ${FAKE_GH}`)).toEqual(['anthropic-key', 'github-token'])
    expect(findOutboundLeaks(`clean body with ${FAKE_TS} and ${FAKE_PATH}`, { isPublic: false, denylist: ['secretorg'] })).toEqual([])
  })

  it('blocks tailnet hosts, user paths, personal emails, and denylist terms when isPublic is true', () => {
    expect(findOutboundLeaks(`See ${FAKE_TS}`, { isPublic: true })).toEqual(['tailnet-host'])
    expect(findOutboundLeaks(`Path ${FAKE_PATH}`, { isPublic: true })).toEqual(['user-path'])
    expect(findOutboundLeaks(`Mail ${FAKE_EMAIL}`, { isPublic: true })).toEqual(['email'])
    expect(findOutboundLeaks('Mentions SecretOrg internal tool', { isPublic: true, denylist: ['secretorg'] })).toEqual(['denylist'])
  })

  it('allows example.com and GitHub noreply emails on public repos', () => {
    expect(findOutboundLeaks('Contact bot@example.com or 123+dev@users.noreply.github.com', { isPublic: true, denylist: ['secretorg'] })).toEqual([])
  })
})

describe('fileStory outbound leak guard', () => {
  const gh = {
    calls: [] as string[][],
    async run(args: string[]) {
      this.calls.push(args)
      return { stdout: '{}', stderr: '' }
    },
  }

  it('blocks filing before calling gh when body contains a secret or public-repo denylist hit', async () => {
    gh.calls = []
    await expect(fileStory(gh, {
      repo: 'acme/public-repo',
      parent: 1,
      title: 'Fix auth',
      body: `## Done when\n- works with ${FAKE_KEY}\n`,
    }, NOW)).rejects.toThrow(StoryFileError)
    expect(gh.calls).toEqual([])

    await expect(fileStory(gh, {
      repo: 'acme/public-repo',
      parent: 1,
      title: 'Internal Host',
      body: '## Done when\n- fix PrivateTerm bug\n',
      publicGuard: { isPublic: true, denylist: ['privateterm'] },
    }, NOW)).rejects.toThrow(/denylist/)
    expect(gh.calls).toEqual([])
  })
})
