// GitHub rejects a GraphQL page whose node count or cost is too high. Both graph readers (issues and PRs) shrink the
// page and read again, so the test and the message cleanup for that failure live here.

/** GitHub's refusal for a page it cannot build within its resource limits. */
const RESOURCE_LIMITS = /Resource limits for this query exceeded|RESOURCE_LIMITS_EXCEEDED/;

/** True when GitHub refused a page for its size, so a smaller page may read. */
export function isResourceLimit(err: unknown): boolean {
  return err instanceof Error && RESOURCE_LIMITS.test(err.message);
}

/**
 * #2073: GitHub times out a page it cannot build in time; `gh` reports it as `HTTP 502`, `HTTP 503` or `HTTP 504`.
 * When GitHub cuts the body off instead, `gh` fails with Go's "unexpected end of JSON input" (a large managed repo, 2026-11-09),
 * and an empty stdout makes `JSON.parse` throw "Unexpected end of JSON input".
 */
const SERVER_TIMEOUT = /HTTP 50[234]\b|unexpected end of JSON input/i;

/** True when GitHub answered a page with a 502, 503 or 504, or cut its body short, so the same cursor may read at a smaller size. */
export function isServerTimeout(err: unknown): boolean {
  return err instanceof Error && SERVER_TIMEOUT.test(err.message);
}

/** #2073: one floor for both graph reads; a page is never read smaller than this. */
export const PAGE_FLOOR = 10;

/** #2073: true when `err` is a resource limit or a 5xx timeout and `size` is above `PAGE_FLOOR`, so the same cursor may read again at `halved(size)`. */
export function canRetry(err: unknown, size: number): boolean {
  return size > PAGE_FLOOR && (isResourceLimit(err) || isServerTimeout(err));
}

/** The next page size after a failed read at `size`. */
export function halved(size: number): number {
  return Math.max(PAGE_FLOOR, Math.floor(size / 2));
}

/** Clean passes (no shrink) in a row before a remembered size doubles back toward its start. */
const CLEAN_PASSES_TO_GROW = 3;

/**
 * #2073: the page size each repo (key lowercased) starts its next pass at. A pass that shrank, or failed, stores the smallest size it
 * reached; after `CLEAN_PASSES_TO_GROW` clean passes the size doubles, up to `start`.
 */
export function createPageSizeMemory(start: number) {
  const held = new Map<string, { size: number; clean: number }>();
  return {
    sizeFor(repo: string): number {
      return held.get(repo.toLowerCase())?.size ?? start;
    },
    /** Records a pass that ended (read or failed) at `size`; `shrunk` is true when it read smaller than it began. */
    settle(repo: string, size: number, shrunk: boolean): void {
      const key = repo.toLowerCase();
      const clean = shrunk ? 0 : (held.get(key)?.clean ?? 0) + 1;
      if (clean >= CLEAN_PASSES_TO_GROW && size < start) held.set(key, { size: Math.min(start, size * 2), clean: 0 });
      else held.set(key, { size, clean });
    },
  };
}

/** The same message repeated back to back (gh separates one entry per error with a space or a newline) is reported once. */
function collapseRepeats(err: Error): Error {
  const sentences = err.message.split(/(?<=\.)\s+/);
  const bare = (s: string): string => s.replace(/^gh: /, '');
  const unique = sentences.filter((s, i) => i === 0 || bare(s) !== bare(sentences[i - 1]!));
  return unique.length === sentences.length ? err : new Error(unique.join(' '));
}

/** `collapseRepeats` for a thrown Error; any other thrown value passes through. */
export function collapseThrown(err: unknown): unknown {
  if (err instanceof Error) return collapseRepeats(err);
  return err;
}
