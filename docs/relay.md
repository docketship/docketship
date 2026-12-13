# Relay (optional)

The relay is a small Cloudflare Worker that receives your GitHub App's webhooks (the messages GitHub sends when an issue, pull request, or check changes) and forwards each one to your Docketship hub immediately over WebSocket. You need it only if you want GitHub changes to appear within seconds; without it, the hub polls GitHub every 15 minutes.

Because a GitHub App has a single webhook URL and secret, each self-hosted relay pairs with its own GitHub App (`docketship github-app register` creates a personal copy of the App manifest in two clicks). No hosted relay ships with Docketship.

## Before you start

The steps below run from a clone of the repo, because the npm package ships neither `relay/` nor deploy scripts:

```bash
git clone https://github.com/docketship/docketship.git && cd docketship && pnpm install
```

You also need a Cloudflare account signed in with `wrangler` (`pnpm exec wrangler login`), and the hub installed (`npx docketship setup`).

## Deploy your relay

1. Register your GitHub App with `docketship github-app register --homepage https://github.com/<owner>/<repo>`. It serves a local page on `127.0.0.1` that creates an App named `docketship-<your gh login>`, writes its private key to `~/.config/docketship/github-app.pem` and webhook secret to `~/.config/docketship/webhook-secret`, and adds the `githubApp` block to `~/.config/docketship/config.json` automatically. Open the printed installation URL to install the App on your account or organization, then open the App's settings (App settings > General), note its Client ID, and enable Device Flow.
2. Put that Client ID in `vars.GITHUB_CLIENT_ID` in `relay/wrangler.jsonc`.
3. Set the two Worker secrets: `wrangler secret put WEBHOOK_SECRET --config relay/wrangler.jsonc` (the contents of `~/.config/docketship/webhook-secret`) and `wrangler secret put GITHUB_CLIENT_SECRET --config relay/wrangler.jsonc` (the App's client secret).
4. Run `pnpm relay:deploy`. It checks that `GITHUB_CLIENT_ID` is set, then runs `wrangler deploy` for `relay/`.
5. In the App's GitHub settings, set the Webhook URL to `https://<your-worker>.workers.dev/github/webhook`, set the Webhook secret to the same `WEBHOOK_SECRET` value, and check Active.

## Point the hub at it

Add the `relay` block to `~/.config/docketship/config.json` on the hub machine (or pass `DOCKETSHIP_RELAY_URL` and `DOCKETSHIP_RELAY_CLIENT_ID` before your first `docketship setup`):

```json
"relay": { "url": "https://<your-worker>.workers.dev", "clientId": "<client id>" }
```

Then run `docketship hub relay-login` on the hub machine. It signs the hub in through GitHub's device flow and saves the relay session at `~/.config/docketship/hub/relay-session`. Restart the hub service afterwards (macOS: `launchctl kickstart -k gui/$(id -u)/com.docketship.docketship-hub`; Linux: `systemctl --user restart docketship-hub`). The hub startup log then prints `relay on` instead of `relay off, backfill every 15 minutes`.

`docketship doctor` and the setup page print `GitHub updates every 15 minutes; a relay makes them instant (docs/relay.md)` while `config.json` has no `relay` key.
