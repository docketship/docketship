// docketship#4075: the part of GitHub the Promote button writes to, held in memory: branches with their files, and pull requests. It answers the `gh api` calls the rule-PR writer makes; any other call fails the
// test that made it, so no test reaches the real `gh`.

import { RunError } from '../../src/ports/types.ts'

/** A call GitHub refused. */
class Refusal extends Error {}

interface FakePr {
  number: number
  head: string
  base: string
  title: string
  body: string
  state: 'open' | 'closed'
  merged: boolean
}

export interface FakeRulePrGh {
  run(args: readonly string[]): Promise<{ stdout: string; stderr: string }>
  /** Branch name to its files (path to text). */
  branches: Map<string, Map<string, string>>
  prs: FakePr[]
  /** Every call, as its argument list. */
  calls: string[][]
  /** The paths `branch` holds that its base `develop` does not, and the paths whose text differs. */
  changed(branch: string): string[]
}

/** `-X METHOD` and the `-f key=value` / `-F key=value` pairs of a `gh api` call. A call with fields and no `-X` is a POST, as `gh` sends it. */
function parse(args: readonly string[]): { method: string; path: string; fields: Record<string, string> } {
  const fields: Record<string, string> = {}
  let method = ''
  let path = ''
  for (let i = 1; i < args.length; i += 1) {
    const arg = args[i] ?? ''
    if (arg === '-X') method = args[(i += 1)] ?? ''
    else if (arg === '-f' || arg === '-F') {
      const pair = args[(i += 1)] ?? ''
      const eq = pair.indexOf('=')
      fields[pair.slice(0, eq)] = pair.slice(eq + 1)
    } else if (path === '') path = arg
    else throw new Error(`fake gh: unexpected argument ${arg} in gh ${args.join(' ')}`)
  }
  return { method: method === '' ? (Object.keys(fields).length > 0 ? 'POST' : 'GET') : method, path, fields }
}

export function fakeRulePrGh(repo: string, seed: Record<string, string> = {}): FakeRulePrGh {
  const branches = new Map<string, Map<string, string>>([['develop', new Map(Object.entries(seed))]])
  const prs: FakePr[] = []
  const calls: string[][] = []
  const notFound = (): Refusal => new Refusal('Not Found (HTTP 404)')
  const reply = (value: unknown): { stdout: string; stderr: string } => ({ stdout: JSON.stringify(value), stderr: '' })
  const prView = (pr: FakePr) => ({ number: pr.number, html_url: `https://github.com/${repo}/pull/${pr.number}`, state: pr.state, merged: pr.merged, head: { ref: pr.head }, base: { ref: pr.base } })

  const run = async (args: readonly string[]): Promise<{ stdout: string; stderr: string }> => {
    try {
      return await answer(args)
    } catch (error) {
      // As the real runner fails: GitHub's answer is on stderr, and the message also holds the command line.
      if (error instanceof Refusal) throw new RunError(`Command failed: gh ${args.join(' ')}\ngh: ${error.message}`, { stderr: `gh: ${error.message}\n`, code: 1 })
      throw error
    }
  }

  const answer = async (args: readonly string[]): Promise<{ stdout: string; stderr: string }> => {
    calls.push([...args])
    if (args[0] !== 'api') throw new Error(`fake gh: unexpected gh ${args.join(' ')}`)
    const { method, path, fields } = parse(args)
    const [route = '', query = ''] = path.split('?')
    if (!route.startsWith(`repos/${repo}`)) throw new Error(`fake gh: ${path} is outside ${repo}`)
    const rest = route.slice(`repos/${repo}`.length)
    if (rest === '' && method === 'GET') return reply({ default_branch: 'develop' })
    if (rest === '/pulls' && method === 'GET') {
      const head = new URLSearchParams(query).get('head')?.split(':')[1]
      return reply(prs.filter((pr) => pr.state === 'open' && pr.head === head).map(prView))
    }
    if (rest === '/pulls' && method === 'POST') {
      const head = fields.head ?? ''
      if (!branches.has(head)) throw new Refusal('Validation Failed (HTTP 422)')
      if (prs.some((pr) => pr.state === 'open' && pr.head === head)) throw new Refusal('A pull request already exists (HTTP 422)')
      const pr: FakePr = { number: 900 + prs.length, head, base: fields.base ?? '', title: fields.title ?? '', body: fields.body ?? '', state: 'open', merged: false }
      prs.push(pr)
      return reply(prView(pr))
    }
    const one = /^\/pulls\/(\d+)$/.exec(rest)
    if (one !== null && (method === 'GET' || method === 'PATCH')) {
      const pr = prs.find((p) => p.number === Number(one[1]))
      if (pr === undefined) throw notFound()
      if (method === 'PATCH' && fields.state === 'closed') pr.state = 'closed'
      return reply(prView(pr))
    }
    const ref = /^\/git\/ref\/heads\/(.+)$/.exec(rest)
    if (ref !== null && method === 'GET') {
      if (!branches.has(ref[1]!)) throw notFound()
      return reply({ object: { sha: `sha-of-${ref[1]}` } })
    }
    if (rest === '/git/refs' && method === 'POST') {
      const name = (fields.ref ?? '').replace(/^refs\/heads\//, '')
      if (branches.has(name)) throw new Refusal('Reference already exists (HTTP 422)')
      branches.set(name, new Map(branches.get((fields.sha ?? '').replace(/^sha-of-/, ''))))
      return reply({ ref: fields.ref })
    }
    const update = /^\/git\/refs\/heads\/(.+)$/.exec(rest)
    if (update !== null && method === 'PATCH') {
      branches.set(update[1]!, new Map(branches.get((fields.sha ?? '').replace(/^sha-of-/, ''))))
      return reply({})
    }
    const contents = /^\/contents\/(.+)$/.exec(rest)
    if (contents !== null && method === 'GET') {
      const text = branches.get(new URLSearchParams(query).get('ref') ?? 'develop')?.get(contents[1]!)
      if (text === undefined) throw notFound()
      return reply({ path: contents[1], content: Buffer.from(text).toString('base64'), sha: 'blob' })
    }
    if (contents !== null && method === 'PUT') {
      const files = branches.get(fields.branch ?? '')
      if (files === undefined) throw notFound()
      // GitHub refuses to replace a file unless the request names its blob sha.
      if (files.has(contents[1]!) && fields.sha === undefined) throw new Refusal('"sha" wasn\'t supplied. (HTTP 422)')
      files.set(contents[1]!, Buffer.from(fields.content ?? '', 'base64').toString('utf8'))
      return reply({})
    }
    throw new Error(`fake gh: unexpected ${method} ${path}`)
  }

  const changed = (branch: string): string[] => {
    const base = branches.get('develop') ?? new Map<string, string>()
    return [...(branches.get(branch) ?? new Map<string, string>())].filter(([file, text]) => base.get(file) !== text).map(([file]) => file).sort()
  }
  return { run, branches, prs, calls, changed }
}
