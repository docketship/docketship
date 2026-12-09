// LIVE-4a (#121): a fake `gh` first on PATH records the GH_TOKEN it runs with. Reads of a covered
// repo carry the installation token; an uncovered repo inherits the login.
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTokenBroker } from '../../../src/github-app/token-broker.js';
import { createGhPort, fetchGraphAsync } from '../../../src/producer/issue-graph/fetch.js';
import { probeChecks, probePulls } from '../../../src/producer/pr-graph/probe.js';
import { fetchRepoWork } from '../../../src/producer/pr-graph/fetch.js';
import { setStoryStatus } from '../../../src/producer/picker/issue-marker-write.js';
import { createPorts } from '../../../src/ports/compose.js';
import { type Ports } from '../../../src/ports/index.js';
import { installPorts } from '../../helpers/install-ports.js';
import { fakeGithub, rsaKeyPair } from '../../helpers/fake-github-app.js';
import { realTmpDir } from '../../helpers/tmp.js';

// #1069: the fake `gh` on PATH runs for real, so this file installs the real ports instead of the test ports.
let previousPorts: Ports;
beforeAll(() => {
  previousPorts = installPorts(createPorts());
});
afterAll(() => {
  installPorts(previousPorts);
});

// #1424: the runners over the broker `install` builds; before one is built they read on the login.
let ghPort = createGhPort(null);

const savedPath = process.env.PATH;
const savedToken = process.env.GH_TOKEN;
let dir = '';
let seenFile = '';
let bodyFile = '';

const PR_PAGE =
  '{"data":{"repository":{"defaultBranchRef":{"name":"develop"},"develop":{"target":{"oid":"d1","statusCheckRollup":{"state":"SUCCESS"}}},"main":null,"pullRequests":{"pageInfo":{"hasNextPage":false,"endCursor":null},"nodes":[]}}}}';
const PAGE = '{"data":{"repository":{"defaultBranchRef":null},"rateLimit":{"cost":1,"remaining":4999}}}';

beforeEach(() => {
  dir = realTmpDir('gh-app-read-');
  seenFile = path.join(dir, 'seen');
  bodyFile = path.join(dir, 'issue-body');
  fs.writeFileSync(bodyFile, '');
  const gh = path.join(dir, 'gh');
  // Every call appends "<GH_TOKEN or unset> <argv[1] argv[2]>"; the reply depends on the call shape.
  fs.writeFileSync(
    gh,
    `#!/bin/sh
printf '%s %s %s\\n' "\${GH_TOKEN-unset}" "$1" "$2" >> '${seenFile}'
case "$1 $2 $3" in
  "api repos/"*)
    # #896: an issue-body edit reads, PATCHes and reads the body again, so this stands in for one issue whose body a PATCH replaces.
    patched=0
    for arg in "$@"; do
      case "$arg" in body=@*) cp "\${arg#body=@}" '${bodyFile}'; patched=1 ;; esac
    done
    if [ "$patched" = 0 ]; then cat '${bodyFile}'; echo; else echo '{}'; fi ;;
  "api -i "*) printf 'HTTP/2.0 200 OK\\r\\nEtag: "e"\\r\\n\\r\\n[]' ;;
  "api --paginate repos/"*) ;;
  "api graphql --paginate") echo '{"number":1,"title":"t","state":"OPEN","body":"","url":"u","parent":null,"blockedBy":{"nodes":[]},"labels":{"nodes":[]}}' ;;
  *) case "$*" in *pullRequests*) printf '%s' '${PR_PAGE}' ;; *) printf '%s' '${PAGE}' ;; esac ;;
esac
`,
    { mode: 0o755 },
  );
  process.env.PATH = `${dir}${path.delimiter}${savedPath}`;
  process.env.GH_TOKEN = 'login-token';
});

afterEach(() => {
  ghPort = createGhPort(null);
  process.env.PATH = savedPath;
  if (savedToken === undefined) delete process.env.GH_TOKEN;
  else process.env.GH_TOKEN = savedToken;
});

const seen = (): string[] => (fs.existsSync(seenFile) ? fs.readFileSync(seenFile, 'utf8').trim().split('\n').map((l) => l.split(' ')[0]!) : []);

function install(selected?: string[]) {
  const clock = { ms: Date.parse('2026-10-08T12:00:00Z') };
  const github = fakeGithub([{ id: 1, login: 'acme', ...(selected ? { selected } : {}) }], () => clock.ms);
  const logs: string[] = [];
  ghPort = createGhPort(createTokenBroker({ appId: 7, privateKey: rsaKeyPair().privateKey, fetch: github.fetch, now: () => clock.ms, log: (m) => logs.push(m) }));
  return { logs, clock };
}

describe('gh read sites with a broker', () => {
  it('fetchGraphAsync runs gh with the installation token', async () => {
    install();
    await fetchGraphAsync('acme/widgets', ghPort);
    expect(seen()).toEqual(['ghs_acme_1']);
  });

  it('fetchGraphAsync switches to a new token after 56 minutes, when 4 are left on the first', async () => {
    const { clock } = install();
    await fetchGraphAsync('acme/widgets', ghPort);
    clock.ms += 56 * 60_000;
    await fetchGraphAsync('acme/widgets', ghPort);
    expect(seen()).toEqual(['ghs_acme_1', 'ghs_acme_2']);
  });

  it('probePulls and probeChecks run gh with the installation token', async () => {
    install();
    await probePulls(ghPort, 'acme/widgets', null);
    await probeChecks(ghPort, 'acme/widgets', 'develop', undefined);
    expect(seen()).toEqual(['ghs_acme_1', 'ghs_acme_1', 'ghs_acme_1']);
  });

  it('fetchGraphAsync with ghPort runs gh with the installation token', async () => {
    install();
    await fetchGraphAsync('acme/widgets', ghPort);
    expect(seen()).toEqual(['ghs_acme_1']);
  });

  it('ghPort.runSync uses a cached token and the login before one is minted', async () => {
    install();
    ghPort.runSync(['api', 'graphql'], { repo: 'acme/widgets' });
    expect(seen()).toEqual(['login-token']);
    await fetchGraphAsync('acme/widgets', ghPort); // mints
    ghPort.runSync(['api', 'graphql'], { repo: 'acme/widgets' });
    expect(seen()).toEqual(['login-token', 'ghs_acme_1', 'ghs_acme_1']);
  });

  it('fetchRepoWork runs every gh call (pulls probe, graphql, two check probes for develop) with the installation token', async () => {
    install();
    const work = await fetchRepoWork('acme/widgets', null, ghPort);
    expect(work.work.repo).toBe('acme/widgets');
    expect(seen()).toEqual(['ghs_acme_1', 'ghs_acme_1', 'ghs_acme_1', 'ghs_acme_1']);
  });

  it('inherits the login for an uncovered repo and logs once across three calls; a second repo logs its own line', async () => {
    const { logs } = install();
    for (let i = 0; i < 3; i++) await fetchGraphAsync('stranger/x', ghPort);
    await fetchGraphAsync('other/y', ghPort);
    expect(seen()).toEqual(['login-token', 'login-token', 'login-token', 'login-token']);
    expect(logs).toEqual([
      'github-app: no installation covers stranger/x; reading on the gh login',
      'github-app: no installation covers other/y; reading on the gh login',
    ]);
  });

  it('reads on the login when the installation selects other repos', async () => {
    install(['acme/other']);
    await fetchGraphAsync('acme/widgets', ghPort);
    expect(seen()).toEqual(['login-token']);
  });
});

describe('two runner sets in one process', () => {
  it('each reads on its own broker, and a set built over null reads on the login after another was built over a broker', async () => {
    install();
    const onLogin = createGhPort(null);
    await fetchGraphAsync('acme/widgets', onLogin);
    await fetchGraphAsync('acme/widgets', ghPort);
    expect(seen()).toEqual(['login-token', 'ghs_acme_1']);
  });
});

describe('gh read sites without a broker', () => {
  it('leaves GH_TOKEN as the login set it', async () => {
    await fetchGraphAsync('acme/widgets', ghPort);
    await fetchGraphAsync('acme/widgets', ghPort);
    expect(seen()).toEqual(['login-token', 'login-token']);
  });
});

describe('gh write sites with a broker installed', () => {
  it('runs the issue-marker write and the issue-actions gh with the login, never the installation token', async () => {
    install();
    await fetchGraphAsync('acme/widgets', ghPort); // the broker has now minted ghs_acme_1
    expect(seen()).toEqual(['ghs_acme_1']);
    expect(setStoryStatus('acme/widgets', 1, { status: 'ready' }).kind).toBe('create'); // a body read, a comments read, one comment POST (#897: never a body PATCH)
    expect(seen().slice(1)).toEqual(['login-token', 'login-token', 'login-token']);
  });
});
