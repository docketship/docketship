# Security and route credentials

Generated from `packages/hub/src/auth-routes.ts` by `pnpm --filter @docketship/hub gen:security`.

## Network and sign-in

- **macOS (Tailscale HTTPS):** `docketship setup` binds the hub to `127.0.0.1` and publishes it over private `tailscale serve` HTTPS. You sign in with your GitHub login and one-time owner password, and can enroll a WebAuthn passkey in Settings.
- **Linux (LAN HTTP fallback):** when Tailscale is not signed in, setup binds `--host 0.0.0.0` over HTTP on the local LAN. Password sign-in works there; passkeys require HTTPS.
- **GitHub permissions:** by default the hub polls GitHub with your signed-in `gh` CLI. Registering the optional GitHub App (`docketship github-app register`) gives the hub read-only tokens (Metadata, Contents, Issues, Pull requests, Checks, Commit statuses) for higher rate limits; writes (labels, comments, merges) always use your `gh` login.
- **Local T3 token:** each agent running T3 Code stores a local T3 session token (`DOCKETSHIP_TOKEN`) in `~/.config/docketship/env` (mode `0600`). The agent uses it only to call T3's loopback HTTP API on the same machine.

## Hub `/api` credentials

The hub accepts four kinds of credential on `/api`:

- **Session**: the browser cookie from the sign-in page (password or passkey). It reaches every page route, and only a session mints an API token, revokes a session or a machine, or issues a pairing code.
- **API read**: a named API token with scope `read`. It reaches the `find` and `get` routes.
- **API write**: a named API token with scope `write` (`DOCKETSHIP_API_TOKEN`). It reaches the same reads, the action verbs and writes a CLI or script presses, and the repo installation token route. It never reaches the routes that mint or revoke a hub credential. `docketship join` writes one to a joined machine, and it opens `/agent-link`.
- **Machine**: the token a pairing code redeemed to before `join` wrote a named write token. It opens `/agent-link`, the repo installation token route, and the few routes a joined machine's command-line tools call.

The hub's shared bearer (`DOCKETSHIP_HUB_TOKEN` in the hub machine's env file) reaches every route. It is deprecated for CLI and script use: prefer a named API token (`DOCKETSHIP_API_TOKEN` in `~/.config/docketship/env`).

A row with no `yes` is open to the shared bearer alone.

| Route | Session | API read | API write | Machine |
| --- | :---: | :---: | :---: | :---: |
| `api-tokens:create` | yes |  |  |  |
| `api-tokens:find` | yes |  |  |  |
| `api-tokens:revoke` | yes |  |  |  |
| `asks:answer` | yes |  | yes |  |
| `asks:backfill` | yes |  | yes |  |
| `asks:find` | yes | yes | yes |  |
| `bugs:find` | yes | yes | yes |  |
| `bugs:retier` | yes |  | yes |  |
| `doctor:find` | yes | yes | yes |  |
| `env:ask-why` | yes |  | yes |  |
| `env:find` | yes | yes | yes |  |
| `env:rerun-release` | yes |  | yes |  |
| `flow:find` | yes | yes | yes | yes |
| `frame:get` | yes | yes | yes |  |
| `hub-resource:get` | yes | yes | yes |  |
| `journal:find` | yes | yes | yes | yes |
| `journal:review` | yes |  | yes |  |
| `lessons:accept` | yes |  | yes |  |
| `lessons:create` | yes |  | yes |  |
| `lessons:fetch` | yes |  | yes | yes |
| `lessons:find` | yes | yes | yes | yes |
| `lessons:get` | yes | yes | yes | yes |
| `lessons:patch` | yes |  | yes |  |
| `lessons:promote` | yes |  | yes |  |
| `lessons:retire` | yes |  | yes |  |
| `lifecycle:find` | yes | yes | yes | yes |
| `limits/budget:turn` | yes |  | yes | yes |
| `limits/model-select:find` | yes | yes | yes |  |
| `limits/model-select:reset` | yes |  | yes |  |
| `limits/model-select:save` | yes |  | yes |  |
| `limits/providers:find` | yes | yes | yes |  |
| `limits:autostart` | yes |  | yes |  |
| `limits:find` | yes | yes | yes |  |
| `limits:get` | yes | yes | yes |  |
| `limits:reset` | yes |  | yes |  |
| `limits:save` | yes |  | yes |  |
| `machine:get` | yes | yes | yes |  |
| `machine:sync-theme` | yes |  | yes |  |
| `machines:get` | yes | yes | yes |  |
| `machines:journey` | yes |  | yes |  |
| `machines:probe` | yes |  | yes |  |
| `machines:revoke` | yes |  |  |  |
| `me/prefs:create` | yes |  | yes |  |
| `me/prefs:find` | yes | yes | yes | yes |
| `me/viewer:find` | yes | yes | yes | yes |
| `merge-lane:find` | yes | yes | yes |  |
| `merge-lane:pause` | yes |  | yes |  |
| `merge-lane:resume` | yes |  | yes |  |
| `order:get` | yes | yes | yes |  |
| `order:update` | yes |  | yes |  |
| `policy-ceiling:find` | yes | yes | yes |  |
| `recurring:find` | yes | yes | yes |  |
| `replay/stats:find` | yes | yes | yes |  |
| `repo-settings:add` | yes |  | yes |  |
| `repo-settings:find` | yes | yes | yes |  |
| `repo-settings:get` | yes |  | yes |  |
| `repo-settings:switch` | yes |  | yes |  |
| `repos/:owner/:name/issues:find` | yes | yes | yes | yes |
| `repos/:owner/:name/issues:get` | yes | yes | yes | yes |
| `repos/:owner/:name/pulls/:number/checks:find` | yes | yes | yes | yes |
| `repos/:owner/:name/pulls:find` | yes | yes | yes | yes |
| `repos/:owner/:name/pulls:get` | yes | yes | yes | yes |
| `repos/:owner/:name:token` |  |  | yes | yes |
| `repos/autostart:find` | yes | yes | yes |  |
| `repos/autostart:save` | yes |  | yes |  |
| `repos/projects:find` | yes | yes | yes | yes |
| `row-log:find` | yes | yes | yes | yes |
| `rows/:id/attempt-room:find` | yes | yes | yes |  |
| `rows/:id/files:find` | yes | yes | yes |  |
| `rows/:id/lifecycle:find` | yes | yes | yes | yes |
| `rows/:id/log:create` | yes |  | yes | yes |
| `rows/:id/log:find` | yes | yes | yes | yes |
| `rows/:id/path:find` | yes | yes | yes | yes |
| `rows/bindings:create` | yes |  | yes | yes |
| `rows/seen:find` | yes | yes | yes |  |
| `rows/seen:get` | yes | yes | yes |  |
| `rows/seen:patch` | yes |  | yes |  |
| `rows:accept-item` | yes |  | yes |  |
| `rows:activate` | yes |  | yes |  |
| `rows:answer` | yes |  | yes |  |
| `rows:answer-input` | yes |  | yes |  |
| `rows:answer-with-text` | yes |  | yes |  |
| `rows:approve` | yes |  | yes |  |
| `rows:bind` | yes |  | yes |  |
| `rows:cancel` | yes |  | yes |  |
| `rows:close` | yes |  | yes |  |
| `rows:close-pr` | yes |  | yes |  |
| `rows:comment-line` | yes |  | yes |  |
| `rows:define` | yes |  | yes |  |
| `rows:discuss` | yes |  | yes |  |
| `rows:dismiss` | yes |  | yes |  |
| `rows:file-follow-up` | yes |  | yes |  |
| `rows:find` | yes | yes | yes | yes |
| `rows:fix` | yes |  | yes |  |
| `rows:flag` | yes |  | yes |  |
| `rows:get` | yes | yes | yes | yes |
| `rows:keep-attempt` | yes |  | yes |  |
| `rows:mark-reviewed` | yes |  | yes |  |
| `rows:merge` | yes |  | yes |  |
| `rows:merge-now` | yes |  | yes |  |
| `rows:move-to-top` | yes |  | yes |  |
| `rows:open` | yes |  | yes |  |
| `rows:promote` | yes |  | yes |  |
| `rows:relaunch-attempt` | yes |  | yes |  |
| `rows:release` | yes |  | yes |  |
| `rows:reopen` | yes |  | yes |  |
| `rows:reply` | yes |  | yes |  |
| `rows:repro` | yes |  | yes |  |
| `rows:rerun-checks` | yes |  | yes |  |
| `rows:resolve-conflict` | yes |  | yes |  |
| `rows:restore` | yes |  | yes |  |
| `rows:resume` | yes |  | yes |  |
| `rows:retire` | yes |  | yes |  |
| `rows:retire-lesson` | yes |  | yes |  |
| `rows:retry` | yes |  | yes |  |
| `rows:review` | yes |  | yes |  |
| `rows:settle` | yes |  | yes |  |
| `rows:snooze` | yes |  | yes |  |
| `rows:start` | yes |  | yes |  |
| `rows:start-attempts` | yes |  | yes |  |
| `rows:start-new` | yes |  | yes |  |
| `rows:start-now` | yes |  | yes |  |
| `rows:stop` | yes |  | yes |  |
| `rows:thread-on-this` | yes |  | yes |  |
| `rows:turn-on` | yes |  | yes |  |
| `rows:unblock` | yes |  | yes |  |
| `rows:undefer` | yes |  | yes |  |
| `rows:unsnooze` | yes |  | yes |  |
| `rows:verify` | yes |  | yes |  |
| `runway:find` | yes | yes | yes |  |
| `scorecard:backfill` | yes |  | yes |  |
| `scorecard:find` | yes | yes | yes |  |
| `server-stop:find` | yes | yes | yes |  |
| `server-stop:save` | yes |  | yes |  |
| `sessions:find` | yes |  |  |  |
| `sessions:revoke` | yes |  |  |  |
| `setup-page:find` | yes | yes | yes |  |
| `setup-page:go` | yes |  | yes |  |
| `setup-page:pair` | yes |  |  |  |
| `setup:apply-first-view` | yes |  | yes |  |
| `setup:apply-repo-setup` | yes |  | yes |  |
| `setup:apply-repos` | yes |  | yes |  |
| `setup:find` | yes | yes | yes |  |
| `setup:record-choice` | yes |  | yes |  |
| `setup:sign-in` | yes |  | yes |  |
| `status-review:find` | yes | yes | yes |  |
| `status-review:save` | yes |  | yes |  |
| `story-budget:find` | yes | yes | yes |  |
| `story-budget:reset` | yes |  | yes |  |
| `story-budget:save` | yes |  | yes |  |
| `system/activity:find` | yes | yes | yes |  |
| `system/readiness:find` | yes | yes | yes |  |
| `system/updater:find` | yes | yes | yes |  |
| `system:find` | yes | yes | yes | yes |
| `system:fix-error` | yes |  | yes |  |
| `system:get` | yes | yes | yes | yes |
| `system:presence` | yes |  | yes |  |
| `system:refresh` | yes |  | yes |  |
| `system:revoke` |  |  |  |  |
| `templates:find` | yes | yes | yes |  |
| `templates:reset` | yes |  | yes |  |
| `templates:save` | yes |  | yes |  |
| `threads/:id/replay/export:find` | yes | yes | yes |  |
| `threads/:id/replay:find` | yes | yes | yes |  |
| `threads:delete` | yes |  | yes |  |
| `threads:find` | yes | yes | yes |  |
| `threads:get` | yes | yes | yes |  |
| `threads:interrupt` | yes |  | yes |  |
| `threads:message` | yes |  | yes |  |
| `threads:open` | yes |  | yes |  |
| `threads:review-with-ai` | yes |  | yes |  |
| `threads:settle` | yes |  | yes |  |
| `threads:suggest-improvement` | yes |  | yes |  |
| `touchpoints:find` | yes | yes | yes |  |
| `views:delete` | yes |  | yes |  |
| `views:find` | yes | yes | yes |  |
| `views:save` | yes |  | yes |  |
| `views:share` | yes |  | yes |  |
| `walkthrough:dismiss` | yes |  | yes |  |
| `walkthrough:file` | yes |  | yes |  |
| `walkthrough:find` | yes | yes | yes |  |
