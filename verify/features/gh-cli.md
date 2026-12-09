# GitHub access through the hub

`docketship gh get` reads GitHub records from the hub's mirror, and `docketship gh-token` prints the hub's GitHub App installation token for a repo. Both reuse `docketship hub`'s URL and token resolution (`--url`, `--token`, `DOCKETSHIP_HUB_URL`, `DOCKETSHIP_HUB_TOKEN`).

## Covers

- subcommands: gh, gh-token

## Sub-features

- `gh get <owner/repo> issues|issue <n>|pulls|pull <n>` prints the JSON of `GET /api/repos/{owner}/{name}/issues`, `/issues/{n}`, `/pulls` or `/pulls/{n}`.
- `gh-token <owner/repo>` calls `POST /api/repos/{owner}/{name}:token` and prints only the token on stdout, so `GH_TOKEN=$(docketship gh-token o/r) gh ...` works.

## How to get to it (user's view)

A terminal runs `docketship hub sandbox --json`, then `docketship gh get sandbox/repo issue 1` and `docketship gh-token sandbox/repo` with the sandbox's `url` and `token`. The sandbox hub serves `sandbox/repo`, holds one mirrored issue and a fake App broker; `hub sandbox --no-app-broker` starts it without the broker.

## Journeys

The live picker does not serve the hub yet. Like the other CLI features, this file carries the shared live-picker journey; a hub journey replaces it at the cutover.

- rows-render: rows >= 1

## End state

`gh get sandbox/repo issue 1` exits 0 and prints the issue; `gh-token sandbox/repo` exits 0 and prints one line, the token; a repo the hub does not serve exits 1 with a `hint:` line; a hub with no App broker exits 1 on `gh-token` with no stdout.

## Gotchas

- The hub answers 404 for a repo outside its registry and 503 when no App installation covers the repo or the broker returns a blank token.
- A malformed `owner/repo`, an unknown `gh get` kind, or a non-positive number exits 2 without a request.
