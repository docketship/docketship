import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { GhError } from '../../src/producer/issue-graph/fetch.js'
import type { OnboardContext } from '../../src/onboard/types.js'
import { fakeGitHub } from './fakes/github.js'
import { tmpDir } from './tmp.js'

export interface FakeRepo {
  label: boolean
  epics: number
  openIssues: number
  override: boolean
}

export interface OnboardFixture {
  ctx: OnboardContext
  dir: string
  /** Every `gh` argv the wizard ran, joined by a space. */
  calls: string[]
  repos: Record<string, FakeRepo>
  /** Repos whose label creation answers an error. */
  failLabel: Set<string>
  signedIn: { value: boolean }
  scopes: { value: string }
  t3Up: { value: boolean }
  checkoutOf: (fullName: string) => string
}

const ghFail = (message: string): never => {
  throw new GhError(message, '')
}

/** A temp HOME-like dir, local checkouts with GitHub remotes, and a fake `gh` over in-memory repo state. */
export function onboardFixture(over: { repos?: Record<string, Partial<FakeRepo>>; withConfig?: boolean; token?: string | undefined; checkouts?: string[] } = {}): OnboardFixture {
  const dir = tmpDir('onboard-')
  const checkouts = join(dir, 'Sites')
  const names = Object.keys(over.repos ?? { 'octo/alpha': {}, 'octo/beta': {} })
  const repos: Record<string, FakeRepo> = {}
  for (const name of names) repos[name] = { label: false, epics: 0, openIssues: 0, override: false, ...over.repos?.[name] }
  const checkoutOf = (fullName: string): string => join(checkouts, fullName.split('/')[1] ?? fullName)
  for (const name of over.checkouts ?? names) {
    mkdirSync(join(checkoutOf(name), '.git'), { recursive: true })
    writeFileSync(join(checkoutOf(name), '.git', 'config'), `[remote "origin"]\n\turl = git@github.com:${name}.git\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n`)
  }
  const configDir = join(dir, 'config')
  const calls: string[] = []
  const failLabel = new Set<string>()
  const signedIn = { value: true }
  const scopes = { value: 'gist, read:org, repo' }
  const t3Up = { value: true }

  const gh = fakeGitHub({ run: async (args) => {
    const line = args.join(' ')
    calls.push(line)
    if (args[0] === 'api' && args[1] === '-i' && args[2] === 'user') {
      if (!signedIn.value) return ghFail('You are not logged into any GitHub hosts. Run gh auth login to authenticate.')
      return `HTTP/2.0 200 OK\nX-Oauth-Scopes: ${scopes.value}\n\n{"login":"octo"}`
    }
    if (args[0] === 'api' && (args[1] ?? '').startsWith('user/repos')) return `${names.join('\n')}\n`
    const route = /^repos\/([^/]+\/[^/?]+)(?:\/(.*))?$/.exec(args[1] ?? '')
    const repo = route === null ? undefined : repos[route[1] ?? '']
    if (args[0] === 'api' && route !== null && repo !== undefined) {
      const rest = route[2] ?? ''
      const post = args.includes('POST')
      if (rest === 'labels/epic') return repo.label ? '{"name":"epic"}' : ghFail('Not Found (HTTP 404)')
      if (rest === 'labels' && post) {
        if (failLabel.has(route[1] ?? '')) return ghFail('Resource not accessible by personal access token (HTTP 403)')
        repo.label = true
        return '{"name":"epic"}'
      }
      if (rest === 'issues' && post) {
        repo.epics += 1
        return JSON.stringify({ number: 1, html_url: `https://github.com/${route[1]}/issues/1` })
      }
      if (rest === '' && args.includes('.open_issues_count')) return `${repo.openIssues}\n`
      if (rest === 'contents/.github/docketship.yml') return repo.override ? '{"name":"docketship.yml"}' : ghFail('Not Found (HTTP 404)')
    }
    if (args[0] === 'api' && (args[1] ?? '').startsWith('search/issues')) {
      const match = /repo:([^+]+)\+/.exec(args[1] ?? '')
      return `${repos[match?.[1] ?? '']?.epics ?? 0}\n`
    }
    return ghFail(`unexpected gh call: ${line}`)
  } })

  const ctx: OnboardContext = {
    gh,
    configDir,
    configPath: join(configDir, 'config.json'),
    registryPath: join(configDir, 'projects.json'),
    onboardingPath: join(configDir, 'onboarding.json'),
    checkoutRoots: [checkouts],
    t3Url: 'http://127.0.0.1:3773',
    token: 'token' in over ? over.token : 'tok',
    fetch: (async () => {
      if (!t3Up.value) throw new TypeError('fetch failed')
      return new Response('ok')
    }) as typeof fetch,
  }
  if (over.withConfig === true) {
    mkdirSync(configDir, { recursive: true })
    writeFileSync(ctx.configPath, JSON.stringify({ t3Url: ctx.t3Url, registryPath: ctx.registryPath, default: { modelSelection: { instanceId: 'claudeAgent', model: 'claude-sonnet-5' }, runtimeMode: 'approval-required', interactionMode: 'default' } }))
  }
  return { ctx, dir, calls, repos, failLabel, signedIn, scopes, t3Up, checkoutOf }
}

/** `extra` adds policy keys (`after_pr`, `review_standard`, ...) to the entry of the repo it is keyed by. */
export function writeRegistry(fx: OnboardFixture, names: string[], extra: Record<string, Record<string, unknown>> = {}): void {
  mkdirSync(fx.ctx.configDir, { recursive: true })
  writeFileSync(fx.ctx.registryPath, JSON.stringify(names.map((name) => ({ name: name.split('/')[1], dir: fx.checkoutOf(name), tracker: `github ${name}`, ...(extra[name] ?? {}) }))))
}
