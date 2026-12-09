// INBOX-5 (reqts/inbox-5-stale.md, "Policy"): the registry's per-repo `stale_after`, `<n>d` or `<n>h`.

const HOUR_MS = 60 * 60 * 1000;

const DEFAULT_STALE_AFTER = '3d';
export const DEFAULT_STALE_AFTER_MS = 3 * 24 * HOUR_MS;

const DEFAULT_EPIC_STALE_AFTER = '14d';
const DEFAULT_EPIC_STALE_AFTER_MS = 14 * 24 * HOUR_MS;

const STALE_AFTER_RE = /^(\d+)([dh])$/;

/** `stale_after` in milliseconds. Absent reads the default; an unparseable value reads the default and warns. */
export function parseStaleAfter(value: unknown, warn: (message: string) => void): number {
  return parseDuration('stale_after', value, DEFAULT_STALE_AFTER, DEFAULT_STALE_AFTER_MS, warn);
}

/** INBOX-9: `epic_stale_after` in milliseconds, parsed like `stale_after`; the default is 14d. */
export function parseEpicStaleAfter(value: unknown, warn: (message: string) => void): number {
  return parseDuration('epic_stale_after', value, DEFAULT_EPIC_STALE_AFTER, DEFAULT_EPIC_STALE_AFTER_MS, warn);
}

function parseDuration(key: string, value: unknown, defaultText: string, defaultMs: number, warn: (message: string) => void): number {
  if (value === undefined) return defaultMs;
  const match = typeof value === 'string' ? STALE_AFTER_RE.exec(value) : null;
  const count = match === null ? 0 : Number(match[1]);
  if (match === null || count <= 0) {
    warn(`${key} ${JSON.stringify(value)} is not <n>d or <n>h, using ${defaultText}`);
    return defaultMs;
  }
  return count * (match[2] === 'd' ? 24 * HOUR_MS : HOUR_MS);
}
