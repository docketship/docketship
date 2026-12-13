// LIVE-4a (#121): a fake GitHub App API for the token broker tests. `fetch` records every request
// and answers the three endpoints the broker calls.

import { generateKeyPairSync } from 'node:crypto';

export function rsaKeyPair(): { privateKey: string; publicKey: string } {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  return { privateKey, publicKey };
}

export interface FakeInstallation {
  id: number;
  login: string;
  /** Repos (`owner/name`) an installation with `repository_selection: 'selected'` covers; absent means `all`. */
  selected?: string[];
  /** LIVE-3 (#33): repos an installation that selects all repositories lists from `GET /installation/repositories`. */
  repos?: string[];
  /** #46: the permissions the installation grants; absent grants every permission a mint asks for. */
  permissions?: Record<string, string>;
}

interface RecordedRequest {
  method: string;
  path: string;
  authorization: string;
  /** The request body text, empty when there is none. */
  body: string;
}

export interface FakeGithub {
  fetch: typeof fetch;
  requests: RecordedRequest[];
  /** Token lifetime in ms for tokens minted from now on. */
  setTtlMs(ms: number): void;
  setInstallations(next: FakeInstallation[]): void;
  failMints(message: string | null): void;
  failLists(fail: boolean): void;
}

export function fakeGithub(installations: FakeInstallation[], nowMs: () => number): FakeGithub {
  let current = installations;
  let ttlMs = 60 * 60_000;
  let minted = 0;
  let mintFailure: string | null = null;
  let listFailure = false;
  const tokenOwner = new Map<string, FakeInstallation>();
  const requests: RecordedRequest[] = [];
  const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const fakeFetch: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const method = init?.method ?? 'GET';
    const authorization = new Headers(init?.headers).get('authorization') ?? '';
    requests.push({ method, path: url.pathname, authorization, body: typeof init?.body === 'string' ? init.body : '' });
    if (method === 'GET' && url.pathname === '/app/installations') {
      if (listFailure) return json(500, { message: 'list down' });
      return json(200, current.map((i) => ({ id: i.id, account: { login: i.login }, repository_selection: i.selected ? 'selected' : 'all', ...(i.permissions === undefined ? {} : { permissions: i.permissions }) })));
    }
    // #134: the App's own record, which names the slug the settings and install URLs hang from.
    if (method === 'GET' && url.pathname === '/app') return json(200, { slug: 'docketship-test' });
    const mint = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(url.pathname);
    if (method === 'POST' && mint) {
      if (mintFailure !== null) return json(500, { message: mintFailure });
      const inst = current.find((i) => i.id === Number(mint[1]));
      if (!inst) return json(404, { message: 'Not Found' });
      // #4396: GitHub answers 422 to a mint that names a repo a `selected` installation does not include.
      const named = typeof init?.body === 'string' ? ((JSON.parse(init.body) as { repositories?: string[] }).repositories ?? []) : [];
      if (inst.selected && named.some((name) => !inst.selected?.some((full) => full.toLowerCase() === `${inst.login}/${name}`.toLowerCase()))) {
        return json(422, { message: 'There is at least one repository that does not exist or is not accessible to the parent installation.' });
      }
      // #46: GitHub answers 422 to a mint that asks for a permission the installation does not grant.
      const asked = typeof init?.body === 'string' ? ((JSON.parse(init.body) as { permissions?: Record<string, string> }).permissions ?? {}) : {};
      const granted = inst.permissions;
      if (granted !== undefined && Object.entries(asked).some(([name, level]) => granted[name] === undefined || (level === 'write' && granted[name] !== 'write'))) {
        return json(422, { message: 'The permissions requested are not granted to this installation.' });
      }
      minted += 1;
      const token = `ghs_${inst.login}_${minted}`;
      tokenOwner.set(token, inst);
      return json(201, { token, expires_at: new Date(nowMs() + ttlMs).toISOString() });
    }
    if (method === 'GET' && url.pathname === '/installation/repositories') {
      const inst = tokenOwner.get(authorization.replace(/^Bearer /, ''));
      if (!inst) return json(401, { message: 'Bad credentials' });
      // LIVE-3 (#33): honours `per_page` and `page`, so a test can make the lister walk several pages.
      const perPage = Number(url.searchParams.get('per_page') ?? 30);
      const page = Number(url.searchParams.get('page') ?? 1);
      const all = inst.selected ?? inst.repos ?? [];
      return json(200, { total_count: all.length, repositories: all.slice((page - 1) * perPage, page * perPage).map((full_name) => ({ full_name })) });
    }
    return json(404, { message: `unexpected ${method} ${url.pathname}` });
  };
  return {
    fetch: fakeFetch,
    requests,
    setTtlMs: (ms) => {
      ttlMs = ms;
    },
    setInstallations: (next) => {
      current = next;
    },
    failMints: (message) => {
      mintFailure = message;
    },
    failLists: (fail) => {
      listFailure = fail;
    },
  };
}
