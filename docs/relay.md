# Relay (optional)

The relay is a small Cloudflare Worker that receives your GitHub App's webhooks (the messages GitHub sends when an issue, pull request or check changes) and pushes each one to your docketship hub at once. You need it only if you want changes on GitHub to show on the review page within seconds; without it, the hub reads GitHub every 15 minutes.

Without a relay, CI state, merges and new issues show up on the next 15-minute pass. Each install deploys its own relay, or runs without one. No relay ships with docketship.

## Before you start

The steps below run from a clone of the repo, because the npm package carries neither `relay/` nor `scripts/`:

```bash
git clone https://github.com/docketship/docketship.git && cd docketship && pnpm install
```

You also need a Cloudflare account and `wrangler` signed in to it (`pnpm exec wrangler login`), and the hub installed on a Mac (`npx docketship setup`).

## Deploy your relay

1. Register your GitHub App with `docketship github-app register`, run from a checkout whose `origin` remote is your docketship repo (or pass `--homepage https://github.com/<owner>/<repo>` from anywhere). It serves one page on `127.0.0.1` with a button that registers an App named `docketship-<your gh login>`. It writes the App's private key to `~/.config/docketship/github-app.pem` and the webhook secret to `~/.config/docketship/webhook-secret`, then prints the App's installation URL and the `githubApp` line for `config.json` (`src/adapters/github-app-register.ts`). Install the App on the account or organization that owns your repos, and add that `githubApp` line to `config.json`. Then open the App's settings, note its client ID (App settings > General) and enable Device Flow there.
2. Put the client ID in `vars.GITHUB_CLIENT_ID` in `relay/wrangler.jsonc`.
3. Set the two Worker secrets: `wrangler secret put WEBHOOK_SECRET --config relay/wrangler.jsonc` (the contents of `~/.config/docketship/webhook-secret`) and `wrangler secret put GITHUB_CLIENT_SECRET --config relay/wrangler.jsonc` (the App's client secret).
4. Run `pnpm relay:deploy`. It refuses to deploy while `GITHUB_CLIENT_ID` is empty, then runs `wrangler deploy` of `relay/`.
5. In the App's settings, set the webhook URL to `https://<your-worker>.workers.dev/github/webhook`, set the webhook secret to the same `WEBHOOK_SECRET` value, and tick Active.

## Point the hub at it

Set both variables before the first `docketship setup` or `docketship init` on that Mac, so the `config.json` it writes carries the relay block:

```sh
DOCKETSHIP_RELAY_URL=https://<your-worker>.workers.dev DOCKETSHIP_RELAY_CLIENT_ID=<client id> docketship setup
```

Both commands write `config.json` only when it does not exist yet (`src/onboard/steps.ts:97`). An existing config takes the block by hand:

```json
"relay": { "url": "https://<your-worker>.workers.dev", "clientId": "<client id>" }
```

Then run `docketship hub relay-login` on the Mac that runs the hub. It signs the hub in through GitHub's device flow and saves the hub's own relay session at `~/.config/docketship/hub/relay-session` (`src/config/config.ts:68`). The hub never reads the session that plain `docketship relay-login` saves (`packages/hub/src/serve-live.ts:371`), so use the `hub` form. The hub reads the session when it starts, so restart the hub service afterwards. The start-up log line then reads `relay on` in place of `relay off, backfill every 15 minutes` (`packages/hub/src/serve-live.ts:494`).

`docketship doctor` and the setup page print `GitHub updates every 15 minutes; a relay makes them instant (docs/relay.md)` while `config.json` has no `relay` key.
