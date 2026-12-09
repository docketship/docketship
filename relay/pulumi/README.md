# docketship relay: Pulumi deploy

Deploys the relay Worker in `relay/src` (design: `reqts/live-7-relay.md`) to a Cloudflare account. The program is
`index.ts`; the resources are in `relay-stack.ts`. Spec: `reqts/live-7-relay-pulumi.md`.

## Deploy

Needs Node 24, pnpm and the Pulumi CLI.

```bash
pnpm install                    # repo root: the relay's own dependencies (hono, zod)
cd relay/pulumi && pnpm install
pulumi login                    # or `pulumi login --local`
pulumi stack init prod

pulumi config set cloudflare:apiToken --secret          # Workers Scripts: Edit on the account
pulumi config set accountId <cloudflare account id>
pulumi config set githubClientId <the App's client ID>  # App settings > General
pulumi config set githubClientSecret --secret           # generate one in the same page
pulumi config set webhookSecret --secret                # the value the App signs deliveries with
pulumi config set accountSubdomain <workers.dev subdomain>   # optional: only prints relayUrl

pulumi up
```

`pulumi up` prints `webhookUrl`. In the GitHub App's settings, enable Device Flow, set the webhook URL to that value and
tick Active. Each machine then sets `"relay": { "url": "<relayUrl>", "clientId": "<client id>" }` in its bridge config
and runs `docketship relay-login`.

## Options

- `scriptName` renames the Worker (default `docketship-relay`).
- `customDomain` takes `{ hostname, zoneId }` and attaches the Worker to that zone instead of enabling workers.dev:
  `pulumi config set --path customDomain.hostname relay.example.com` and `... customDomain.zoneId <zone id>`.

## Notes

- Rotate a secret with `pulumi config set --secret <key>` then `pulumi up`. The Cloudflare provider does not diff secret values, so the program also writes a keyed fingerprint of both secrets into the script's annotation; that is what makes `pulumi up` update the Worker.
- The program reads its own stack's last `migrationTag` output (`pulumi.StackReference`) and sends the Durable Object migration only until that tag exists. Cloudflare rejects a repeated `v1` migration with error 10079.
- Use either this stack or `pnpm relay:deploy` for one account. Both own the script `docketship-relay`.
- `pulumi destroy` deletes the Worker and, with it, the Durable Object's delivery log and sessions.
- `Pulumi.<stack>.yaml` holds encrypted secrets for your stack and is git-ignored.

## Tests

`pnpm test` runs `tests/relay-stack.test.ts` under Pulumi mocks: no Cloudflare account or network.
