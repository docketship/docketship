// LIVE-4a (#121): the App JWT is RS256 over node:crypto, valid for under ten minutes.
import { createPublicKey, verify } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { appJwt } from '../../../src/github-app/jwt.js';
import { rsaKeyPair } from '../../helpers/fake-github-app.js';

const b64 = (s: string): Buffer => Buffer.from(s, 'base64url');

describe('appJwt', () => {
  const { privateKey, publicKey } = rsaKeyPair();
  const jwt = appJwt(12345, privateKey, 1_700_000_000);
  const [header, payload, signature] = jwt.split('.') as [string, string, string];

  it('verifies against the public key as RS256 over header.payload', () => {
    expect(JSON.parse(b64(header).toString())).toEqual({ alg: 'RS256', typ: 'JWT' });
    expect(verify('RSA-SHA256', Buffer.from(`${header}.${payload}`), createPublicKey(publicKey), b64(signature))).toBe(true);
  });

  it('names the app as issuer and expires within ten minutes of iat', () => {
    const claims = JSON.parse(b64(payload).toString()) as { iss: string | number; iat: number; exp: number };
    expect(String(claims.iss)).toBe('12345');
    expect(claims.iat).toBe(1_700_000_000 - 60);
    expect(claims.exp).toBe(1_700_000_000 + 540);
    expect(claims.exp - claims.iat).toBeLessThanOrEqual(600);
  });

  it('does not verify against a different key', () => {
    const other = rsaKeyPair();
    expect(verify('RSA-SHA256', Buffer.from(`${header}.${payload}`), createPublicKey(other.publicKey), b64(signature))).toBe(false);
  });
});
