// LIVE-7 (#138): `pulumi up` entry. Stack config keys are listed in reqts/live-7-relay-pulumi.md and relay/pulumi/README.md.

import * as pulumi from '@pulumi/pulumi'
import { bundleRelay } from './bundle.ts'
import { deployRelay } from './relay-stack.ts'

const config = new pulumi.Config()
const bundle = await bundleRelay()

// The Cloudflare provider resends the Durable Object migration on every update, and Cloudflare rejects it once the
// Worker already carries that tag. This stack's own last outputs say whether the migration was applied.
const self = new pulumi.StackReference(`${pulumi.getOrganization()}/${pulumi.getProject()}/${pulumi.getStack()}`)

const outputs = deployRelay({
  accountId: config.require('accountId'),
  scriptName: config.get('scriptName') ?? 'docketship-relay',
  githubClientId: config.require('githubClientId'),
  githubClientSecret: config.requireSecret('githubClientSecret'),
  webhookSecret: config.requireSecret('webhookSecret'),
  accountSubdomain: config.get('accountSubdomain'),
  customDomain: config.getObject<{ hostname: string; zoneId: string }>('customDomain'),
  bundle,
  appliedMigrationTag: self.getOutput('migrationTag') as pulumi.Output<string | undefined>,
})

export const relayUrl = outputs.relayUrl
export const webhookUrl = outputs.webhookUrl
export const migrationTag = outputs.migrationTag
