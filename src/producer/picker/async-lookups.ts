// Parses the `gh api -i` head the probes read.

const HTTP_STATUS_RE = /^HTTP\/\S+\s+(\d{3})/;
const ETAG_HEADER_RE = /^etag:\s*(\S.*?)\s*$/im;

/** The status code and `Etag` header of `gh api -i` output; the body after the blank line is not searched. */
export function parseHttpHead(raw: unknown): { status: number | null; etag: string | null } {
  if (typeof raw !== 'string') return { status: null, etag: null };
  const head = raw.split(/\r?\n\r?\n/, 1)[0] ?? '';
  const status = HTTP_STATUS_RE.exec(head);
  return { status: status === null ? null : Number(status[1]), etag: ETAG_HEADER_RE.exec(head)?.[1] ?? null };
}
