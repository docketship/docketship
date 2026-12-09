// LIVE-7 (#138): runs deployRelay under Pulumi mocks and checks the resource inputs the Cloudflare API will receive.

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as pulumi from '@pulumi/pulumi'
import { beforeAll, describe, expect, it } from 'vitest'

interface Recorded {
  type: string
  name: string
  inputs: Record<string, unknown>
}

const recorded: Recorded[] = []
const here = path.dirname(fileURLToPath(import.meta.url))

beforeAll(async () => {
  await pulumi.runtime.setMocks(
    {
      newResource: (args) => {
        recorded.push({ type: args.type, name: args.name, inputs: args.inputs })
        const state = args.type === 'random:index/randomPassword:RandomPassword' ? { ...args.inputs, result: 'fingerprint-key' } : args.inputs
        return { id: `${args.name}-id`, state }
      },
      call: (args) => args.inputs,
    },
    'docketship-relay',
    'test',
    false,
  )
})

async function deploy(extra: Record<string, unknown> = {}) {
  recorded.length = 0
  const { deployRelay } = await import('../relay-stack.ts')
  const out = deployRelay({
    accountId: 'acct-1',
    scriptName: 'docketship-relay',
    githubClientId: 'Iv1.abc',
    githubClientSecret: pulumi.secret('client-secret'),
    webhookSecret: pulumi.secret('whsec'),
    bundle: 'export default {}',
    ...extra,
  })
  await new Promise((resolve) => pulumi.all(out.resources.map((r) => r.id)).apply(resolve))
  const migrationTag = await new Promise<string | undefined>((resolve) => out.migrationTag.apply(resolve))
  const relayUrl = await new Promise<string | undefined>((resolve) => out.relayUrl.apply(resolve))
  const webhookUrl = await new Promise<string | undefined>((resolve) => out.webhookUrl.apply(resolve))
  return { relayUrl, webhookUrl, migrationTag }
}

// Pulumi marks a whole input secret when any part of it is, and the mock sees {<secret signature>, value}.
const SECRET_SIGNATURE = '1b47061264138c4ac30d75fd1eb44270'
const isSecret = (v: unknown): v is { value: unknown } =>
  typeof v === 'object' && v !== null && Object.values(v).includes(SECRET_SIGNATURE)
const unwrap = (v: unknown): unknown => (isSecret(v) ? v.value : v)

const ofType = (suffix: string) => recorded.filter((r) => r.type.endsWith(suffix))

describe('deployRelay', () => {
  it('declares one script with the Durable Object, its SQLite migration and observability', async () => {
    await deploy()
    const scripts = ofType(':WorkersScript')
    expect(scripts).toHaveLength(1)
    const inputs = scripts[0]!.inputs
    expect(inputs).toMatchObject({
      accountId: 'acct-1',
      scriptName: 'docketship-relay',
      mainModule: 'relay.mjs',
      content: 'export default {}',
      migrations: { newTag: 'v1', newSqliteClasses: ['Relay'] },
      observability: { enabled: true },
    })
    expect(unwrap(inputs.bindings)).toContainEqual({ name: 'RELAY', type: 'durable_object_namespace', className: 'Relay' })
  })

  // Cloudflare rejects an upload whose migration old_tag differs from the Worker's tag, so once the Worker has
  // applied v1 the program stops sending the migration.
  it('omits the migration once the Worker reports the tag it applied', async () => {
    await deploy({ appliedMigrationTag: 'v1' })
    expect(ofType(':WorkersScript')[0]!.inputs.migrations).toBeUndefined()
  })

  it('sends the client ID as plain text and both secrets as secret_text', async () => {
    await deploy()
    const raw = ofType(':WorkersScript')[0]!.inputs.bindings
    expect(isSecret(raw)).toBe(true)
    const bindings = unwrap(raw) as Array<Record<string, unknown>>
    expect(bindings).toContainEqual({ name: 'GITHUB_CLIENT_ID', type: 'plain_text', text: 'Iv1.abc' })
    expect(bindings).toContainEqual({ name: 'WEBHOOK_SECRET', type: 'secret_text', text: 'whsec' })
    expect(bindings).toContainEqual({ name: 'GITHUB_CLIENT_SECRET', type: 'secret_text', text: 'client-secret' })
  })

  // The Cloudflare provider does not diff secret_text bindings, so a rotated secret alone leaves `pulumi up`
  // reporting "unchanged". An annotation derived from the secrets makes the script update.
  it('changes the script annotation when a secret changes, without containing either secret', async () => {
    const message = async (extra: Record<string, unknown>) => {
      await deploy(extra)
      const annotations = unwrap(ofType(':WorkersScript')[0]!.inputs.annotations) as { workersMessage?: string } | undefined
      return annotations?.workersMessage
    }
    const base = await message({})
    const rotatedClient = await message({ githubClientSecret: pulumi.secret('client-secret-2') })
    const rotatedWebhook = await message({ webhookSecret: pulumi.secret('whsec-2') })
    expect(base).toMatch(/^secrets [0-9a-f]{16}$/)
    expect(rotatedClient).not.toBe(base)
    expect(rotatedWebhook).not.toBe(base)
    expect(await message({})).toBe(base)
    expect(JSON.stringify([base, rotatedClient, rotatedWebhook])).not.toMatch(/whsec|client-secret/)
  })

  it('uses the compatibility date wrangler.jsonc declares', async () => {
    await deploy()
    const wrangler = readFileSync(path.join(here, '../../wrangler.jsonc'), 'utf8')
    const date = /"compatibility_date":\s*"([^"]+)"/.exec(wrangler)?.[1]
    expect(date).toBeDefined()
    expect(ofType(':WorkersScript')[0]!.inputs.compatibilityDate).toBe(date)
  })

  it('enables the workers.dev route and prints the URL when the account subdomain is known', async () => {
    const out = await deploy({ accountSubdomain: 'acme' })
    expect(ofType(':WorkersScriptSubdomain')[0]!.inputs).toMatchObject({ accountId: 'acct-1', scriptName: 'docketship-relay', enabled: true })
    expect(ofType(':WorkersCustomDomain')).toHaveLength(0)
    expect(out.relayUrl).toBe('https://docketship-relay.acme.workers.dev')
    expect(out.webhookUrl).toBe('https://docketship-relay.acme.workers.dev/github/webhook')
  })

  it('leaves the URL undefined without a custom domain or an account subdomain', async () => {
    const out = await deploy()
    expect(out.relayUrl).toBeUndefined()
    expect(out.webhookUrl).toBeUndefined()
  })

  it('attaches a custom domain instead of workers.dev when one is given', async () => {
    const out = await deploy({ customDomain: { hostname: 'relay.example.com', zoneId: 'zone-1' } })
    expect(ofType(':WorkersCustomDomain')[0]!.inputs).toMatchObject({
      accountId: 'acct-1',
      hostname: 'relay.example.com',
      zoneId: 'zone-1',
      service: 'docketship-relay',
    })
    expect(ofType(':WorkersScriptSubdomain')).toHaveLength(0)
    expect(out.webhookUrl).toBe('https://relay.example.com/github/webhook')
  })
})
