// LIVE-159 (#159): the bridge keeps its user's device-flow token and refresh token in a mode-600 file beside the relay session.
import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest'
import { userTokenFile, userTokenPathFor } from '../../../src/github-app/user-token-store.js';
import { realTmpDir } from '../../helpers/tmp.js';

let dir: string;
beforeEach(() => {
  dir = realTmpDir('user-token-store-');
});
describe('user token file', () => {
  it('sits beside the relay session as github-user-token.json', () => {
    expect(userTokenPathFor('/home/u/.config/docketship/relay-session')).toBe('/home/u/.config/docketship/github-user-token.json');
  });

  it('writes both tokens at mode 600 inside a mode 700 directory it creates, and reads them back', () => {
    const file = path.join(dir, 'nested', 'github-user-token.json');
    const store = userTokenFile(file);
    store.write({ accessToken: 'ghu_a', refreshToken: 'ghr_a', expiresAt: 1234 });
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
    expect(store.read()).toEqual({ accessToken: 'ghu_a', refreshToken: 'ghr_a', expiresAt: 1234 });
    expect(fs.readdirSync(path.dirname(file))).toEqual(['github-user-token.json']);
  });

  it('keeps mode 600 when it overwrites an existing file', () => {
    const file = path.join(dir, 'github-user-token.json');
    fs.writeFileSync(file, '{}', { mode: 0o644 });
    userTokenFile(file).write({ accessToken: 'ghu_b' });
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  it('reads null for a missing file and for one that is not a token record', () => {
    const file = path.join(dir, 'github-user-token.json');
    expect(userTokenFile(file).read()).toBeNull();
    fs.writeFileSync(file, 'not json');
    expect(userTokenFile(file).read()).toBeNull();
    fs.writeFileSync(file, JSON.stringify({ nope: 1 }));
    expect(userTokenFile(file).read()).toBeNull();
  });
});
