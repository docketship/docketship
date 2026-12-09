import { describe, expect, it } from 'vitest';
import { parseHttpHead } from '../../../../src/producer/picker/async-lookups.js';

describe('parseHttpHead', () => {
  it('reads the status and Etag from the head of `gh api -i` output', () => {
    expect(parseHttpHead('HTTP/2.0 200 OK\r\nEtag: W/"abc"\r\n\r\n[]')).toEqual({ status: 200, etag: 'W/"abc"' });
  });

  it('reads a 304 that carries no Etag', () => {
    expect(parseHttpHead('HTTP/2.0 304 Not Modified\r\n\r\n')).toEqual({ status: 304, etag: null });
  });

  it('does not search the body for an Etag, and answers null for a non-string', () => {
    expect(parseHttpHead('HTTP/2.0 200 OK\r\n\r\netag: x')).toEqual({ status: 200, etag: null });
    expect(parseHttpHead(undefined)).toEqual({ status: null, etag: null });
  });
});
