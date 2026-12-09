// LIVE-7 (#138): the resources that make up one deployed relay. index.ts feeds it stack config; tests feed it mocks.

import { createHmac } from 'node:crypto'
import * as cloudflare from '@pulumi/cloudflare'
import * as pulumi from '@pulumi/pulumi'
import * as random from '@pulumi/random'

/** Keep equal to `compatibility_date` in relay/wrangler.jsonc; a test checks it. */
export const COMPATIBILITY_DATE = '2026-10-01'
export const MAIN_MODULE = 'relay.mjs'

export interface CustomDomain {
  hostname: string
  zoneId: string
}

export interface RelayArgs {
  accountId: string
  scriptName: string
  githubClientId: string
  githubClientSecret: pulumi.Input<string>
  webhookSecret: pulumi.Input<string>
  /** The Worker as one ES module; see bundle.ts. */
  bundle: string
  /** The account's workers.dev subdomain. Only used to print the URL. */
  accountSubdomain?: string
  customDomain?: CustomDomain
  /** The migration tag the Worker reported after the last successful update; index.ts reads it from this stack's outputs. */
  appliedMigrationTag?: pulumi.Input<string | undefined>
}

export interface RelayOutputs {
  /** Export as `migrationTag` so the next update knows the migration is applied. */
  migrationTag: pulumi.Output<string>
  /** Every resource created; tests await their ids to know registration finished. */
  resources: pulumi.CustomResource[]
  relayUrl: pulumi.Output<string | undefined>
  webhookUrl: pulumi.Output<string | undefined>
}

export function deployRelay(args: RelayArgs): RelayOutputs {
  // The Cloudflare provider does not diff secret_text bindings, so rotating a secret alone leaves `pulumi up` at
  // "unchanged" and the Worker on the old value. This annotation changes whenever either secret does. It is an HMAC
  // under a random key kept in the stack, so a weak secret cannot be guessed from the value Cloudflare shows.
  const fingerprintKey = new random.RandomPassword('secrets-fingerprint-key', { length: 32 })
  const secretsFingerprint = pulumi
    .all([fingerprintKey.result, args.webhookSecret, args.githubClientSecret])
    .apply(([key, webhook, client]) => createHmac('sha256', key).update(`${webhook}\0${client}`).digest('hex').slice(0, 16))

  const script = new cloudflare.WorkersScript('relay', {
    accountId: args.accountId,
    scriptName: args.scriptName,
    mainModule: MAIN_MODULE,
    content: args.bundle,
    compatibilityDate: COMPATIBILITY_DATE,
    bindings: [
      { name: 'RELAY', type: 'durable_object_namespace', className: 'Relay' },
      { name: 'GITHUB_CLIENT_ID', type: 'plain_text', text: args.githubClientId },
      { name: 'WEBHOOK_SECRET', type: 'secret_text', text: args.webhookSecret },
      { name: 'GITHUB_CLIENT_SECRET', type: 'secret_text', text: args.githubClientSecret },
    ],
    // Cloudflare rejects an upload whose migration old_tag differs from the Worker's tag, so send v1 only until applied.
    migrations: pulumi.output(args.appliedMigrationTag).apply((tag) => (tag === undefined ? { newTag: 'v1', newSqliteClasses: ['Relay'] } : undefined)),
    observability: { enabled: true },
    annotations: { workersMessage: pulumi.interpolate`secrets ${secretsFingerprint}` },
  })

  const resources: pulumi.CustomResource[] = [script]
  let host: string | undefined
  if (args.customDomain !== undefined) {
    const domain = new cloudflare.WorkersCustomDomain(
      'relay-domain',
      {
        accountId: args.accountId,
        zoneId: args.customDomain.zoneId,
        hostname: args.customDomain.hostname,
        service: script.scriptName,
      },
      { dependsOn: [script] },
    )
    resources.push(domain)
    host = args.customDomain.hostname
  } else {
    const subdomain = new cloudflare.WorkersScriptSubdomain(
      'relay-subdomain',
      { accountId: args.accountId, scriptName: script.scriptName, enabled: true },
      { dependsOn: [script] },
    )
    resources.push(subdomain)
    if (args.accountSubdomain !== undefined) host = `${args.scriptName}.${args.accountSubdomain}.workers.dev`
  }

  const relayUrl = pulumi.output(host === undefined ? undefined : `https://${host}`)
  return { resources, migrationTag: script.migrationTag, relayUrl, webhookUrl: relayUrl.apply((url) => (url === undefined ? undefined : `${url}/github/webhook`)) }
}
