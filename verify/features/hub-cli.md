# Hub CLI and sandbox

`docketship hub` drives the rebuild's Feathers hub (`packages/hub`): `hub serve` runs the live hub, `hub sandbox` starts a throwaway hub with an in-process agent over a fixture T3 database, `hub get` and `hub call` make authenticated Feathers REST calls and print JSON. `docketship agent run` is a machine's agent: it reports that machine's T3 threads to a hub.

## Covers

- subcommands: hub, agent

## Sub-features

- `hub sandbox [--json]` starts a hub on a free port with a generated token and an in-memory store, plus an agent reading a fixture `statev2.sqlite` through a fake T3 client, and prints `{ url, token, pid, stateDir }`. SIGTERM, SIGINT, or the death of its parent process (polled every 500 ms) stops it and removes its temp directory.
- `hub serve [--port N] [--relay --relay-session <path>]` (default port 8977) runs the hub on 127.0.0.1 over the sqlite state store (`stateStore.url` in the config, else `DOCKETSHIP_STATE_URL`) with every key, record set and log under `hub:`. It takes the bearer from `DOCKETSHIP_HUB_TOKEN`, refreshes the GitHub mirror by a backfill of each registry repo every 5 minutes (one log line per repo per pass, through the per-repo read window), mints App installation tokens through the broker, and serves the repos the registry tracks. It opens no relay connection by default; `--relay` needs `--relay-session <path>`, a session file other than the bridge's, and exits 2 without one. It reads the registry's policy (default config layered, no repo override file) so rows match the bridge's, and holds an empty ledger. It runs no automation and makes no GitHub write. `launchd/install-hub.sh` renders its launchd job.
- `agent run --hub <url>` reads this machine's T3 (the `statev2.sqlite` reader, and the T3 client on `DOCKETSHIP_TOKEN`), connects to `<url>/agent-link` with `DOCKETSHIP_HUB_TOKEN` as the bearer under the machine's hostname, and reconnects with backoff when the link drops. `launchd/install-agent.sh <url>` renders its launchd job.
- `hub get <path>` reads a service (`/api/threads`, `/api/rows`, `/api/system`).
- `hub call <service>[/<id>]:<verb> [json]` calls a declared `feathers-rpc` verb, such as `threads/<id>:settle`.

## How to get to it (user's view)

The hub is an agent and developer tool until the cutover: nothing on the picker page reads it yet. A terminal runs `docketship hub sandbox --json` and passes its `url` and `token` to `hub get` and `hub call`, or sets `DOCKETSHIP_HUB_URL` and `DOCKETSHIP_HUB_TOKEN`.

## Driving it with `docketship drive`

`drive` scripts the bridge's page and does not reach the hub. The hub is driven with its own commands:

```sh
docketship hub sandbox --json
docketship hub get /api/threads --url <url> --token <token>
docketship hub call threads/sandbox-thread-1:settle --url <url> --token <token>
```

## Journeys

The live picker does not serve the hub yet. Like the other CLI features, this file carries the shared live-picker journey; a hub journey replaces it at the cutover.

- rows-render: rows >= 1

## End state

`hub sandbox --json` prints a `url` and `token`; `hub get /api/threads` exits 0 with the fixture's two threads in a Feathers page; `hub call threads/<id>:settle` exits 0 and prints the agent's reply, which is `{}` today because a settle reply carries no result fields; after SIGTERM the port no longer listens and `stateDir` is gone.

## Gotchas

- `hub serve` and `agent run` stop on SIGTERM or SIGINT, or when their parent process changes. Under launchd the parent is launchd, so only a signal stops them.
- `hub serve` needs `DOCKETSHIP_HUB_TOKEN` and a state store URL; without either it exits 2 naming the missing one.

- A Feathers error prints its body and a `hint:` line to stderr and exits 1; a usage error or a missing URL or token exits 2.
- A target that starts with `//`, holds `://`, or holds a backslash is refused with exit 2 and no request. The request URL is the base URL's origin and path prefix plus the target's path, so `--url http://h:1/prefix` keeps `/prefix` and the token only goes to the base URL's host.
- A sandbox started with `&` from a shell stops when that shell exits.
- `call` sends `{}` when no JSON body is given, and a target that does not start with `/` gets the `/api/` prefix.
