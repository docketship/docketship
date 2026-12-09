// CONFIG-2 (#37): a repo's committed override file, read through the GitHub contents API so no clone is needed.
import { parse } from 'yaml';
import { z } from 'zod';
import type { GitHubPort } from '../ports/index.js';
import { parseHttpHead } from '../producer/picker/async-lookups.js';
import { PolicySchema, type PolicyValues } from './keys.js';
import { errorFirstLine } from '../util/errors.js'

/** The file is named after the product, which the owner confirmed as `docketship` (#606); this constant is the one place that changes. */
export const REPO_FILE_PATH = '.github/docketship.yml';

/** A 404 carries no ETag, so a repo with no file is probed again only after this long. */
const ABSENT_RECHECK_MS = 10 * 60 * 1000;

/** What a poller keeps between reads. `policy: null` is no usable file: absent (`etag: null`) or invalid (`invalid` set). */
export interface RepoFileHeld {
  policy: PolicyValues | null;
  etag: string | null;
  checkedAt: number;
  /** Why the file exists but gives no policy. */
  invalid?: string;
}

export function bodyOf(raw: string): string {
  const split = raw.search(/\r?\n\r?\n/);
  return split < 0 ? '' : raw.slice(split).replace(/^\r?\n\r?\n/, '');
}

export function policyFrom(repo: string, text: string): { policy: PolicyValues } | { invalid: string } {
  let doc: unknown;
  try {
    doc = parse(text);
  } catch (error) {
    return { invalid: `${repo} ${REPO_FILE_PATH} is not YAML: ${errorFirstLine(error)}` };
  }
  const parsed = PolicySchema.safeParse(doc ?? {});
  if (!parsed.success) return { invalid: `${repo} ${REPO_FILE_PATH} is not valid policy: ${z.prettifyError(parsed.error).replace(/\n+/g, '; ')}` };
  return { policy: parsed.data };
}

/**
 * The repo's override file. Absent (404) is held for `ABSENT_RECHECK_MS` with no call; a present file is revalidated on
 * every read with `If-None-Match`, and a 304 costs no rate limit. Rejects on any other failure (the caller keeps `held`).
 */
export async function readRepoFile(repo: string, held: RepoFileHeld | null, gh: Pick<GitHubPort, 'run'>, now: number): Promise<RepoFileHeld> {
  if (held !== null && held.policy === null && held.etag === null && held.invalid === undefined && now - held.checkedAt < ABSENT_RECHECK_MS) return held;
  const etag = held?.etag ?? null;
  const args = ['api', '-i', '-H', 'Accept: application/vnd.github.raw+json', ...(etag === null ? [] : ['-H', `If-None-Match: ${etag}`]), `repos/${repo}/contents/${REPO_FILE_PATH}`];
  let raw: string;
  try {
    raw = (await gh.run(args, { repo })).stdout;
  } catch (err) {
    // `gh` exits 1 on a 304 or a 404 and prints the response on stdout.
    const stdout: unknown = typeof err === 'object' && err !== null && 'stdout' in err ? err.stdout : undefined;
    const status = parseHttpHead(stdout).status;
    if (status === 404) return { policy: null, etag: null, checkedAt: now };
    if (status === 304 && held !== null) return { ...held, checkedAt: now };
    throw err;
  }
  const head = parseHttpHead(raw);
  if (head.status !== 200) throw new Error(`gh api ${repo} ${REPO_FILE_PATH}: unexpected status ${head.status ?? 'none'}`);
  const result = policyFrom(repo, bodyOf(raw));
  return 'policy' in result ? { policy: result.policy, etag: head.etag, checkedAt: now } : { policy: null, etag: head.etag, checkedAt: now, invalid: result.invalid };
}
