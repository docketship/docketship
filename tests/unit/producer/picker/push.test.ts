import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { readRegistry } from '../../../../src/config/registry.js';
import { tmpDir } from '../../../helpers/tmp.js';

describe('readRegistry', () => {
  it('reads a JSON array of {name, dir}', () => {
    const tmpFile = path.join(tmpDir('picker-registry-'), 'projects.json');
    fs.writeFileSync(tmpFile, JSON.stringify([{ name: 'a', dir: '/tmp/a', extra: 'ignored' }]));
    const registry = readRegistry(tmpFile);
    expect(registry).toEqual([{ name: 'a', dir: '/tmp/a' }]);
  });

  it('keeps a string `tracker` field (SOURCE-1)', () => {
    const tmpFile = path.join(tmpDir('picker-registry-tracker-'), 'projects.json');
    fs.writeFileSync(tmpFile, JSON.stringify([{ name: 'a', dir: '/tmp/a', tracker: 'github o/a' }, { name: 'b', dir: '/tmp/b', tracker: 3 }]));
    expect(readRegistry(tmpFile)).toEqual([{ name: 'a', dir: '/tmp/a', tracker: 'github o/a' }, { name: 'b', dir: '/tmp/b' }]);
  });

  it('keeps a string `stale_after` field (INBOX-5)', () => {
    const tmpFile = path.join(tmpDir('picker-registry-stale-'), 'projects.json');
    fs.writeFileSync(tmpFile, JSON.stringify([{ name: 'a', dir: '/tmp/a', stale_after: '14d' }, { name: 'b', dir: '/tmp/b', stale_after: 7 }]));
    expect(readRegistry(tmpFile)).toEqual([{ name: 'a', dir: '/tmp/a', stale_after: '14d' }, { name: 'b', dir: '/tmp/b' }]);
  });

  it('keeps a string `epic_stale_after` field and drops a non-string one (INBOX-9)', () => {
    const tmpFile = path.join(tmpDir('picker-registry-epic-stale-'), 'projects.json');
    fs.writeFileSync(tmpFile, JSON.stringify([{ name: 'a', dir: '/tmp/a', epic_stale_after: '30d' }, { name: 'b', dir: '/tmp/b', epic_stale_after: 7 }]));
    const original = process.stderr.write.bind(process.stderr);
    process.stderr.write = (() => true) as typeof process.stderr.write;
    try {
      expect(readRegistry(tmpFile)).toEqual([{ name: 'a', dir: '/tmp/a', epic_stale_after: '30d' }, { name: 'b', dir: '/tmp/b' }]);
    } finally {
      process.stderr.write = original;
    }
  });

  it('warns on stderr and turns autostart off when `autostart` is not an object (docketship#724)', () => {
    const tmpFile = path.join(tmpDir('picker-registry-autostart-'), 'projects.json');
    fs.writeFileSync(tmpFile, JSON.stringify([{ name: 'a', dir: '/tmp/a', autostart: true }, { name: 'b', dir: '/tmp/b', autostart: 'yes' }, { name: 'c', dir: '/tmp/c', autostart: 3 }, { name: 'd', dir: '/tmp/d', autostart: null }]));
    const stderrChunks: string[] = [];
    const original = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string) => {
      stderrChunks.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    let registry: ReturnType<typeof readRegistry>;
    try {
      registry = readRegistry(tmpFile);
    } finally {
      process.stderr.write = original;
    }
    expect(registry.map((p) => 'autostart' in p)).toEqual([false, false, false, false]);
    const stderr = stderrChunks.join('');
    for (const index of [0, 1, 2]) expect(stderr).toContain(`picker: registry entry ${index}: autostart must be an object { max, labels? }, autostart is off`);
    expect(stderr).not.toContain('registry entry 3');
  });

  it('warns on stderr and uses the default when `stale_after` is not a string (INBOX-5)', () => {
    const tmpFile = path.join(tmpDir('picker-registry-stale-type-'), 'projects.json');
    fs.writeFileSync(tmpFile, JSON.stringify([{ name: 'a', dir: '/tmp/a', stale_after: '14d' }, { name: 'b', dir: '/tmp/b', stale_after: 7 }, { name: 'c', dir: '/tmp/c' }]));

    const stderrChunks: string[] = [];
    const original = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string) => {
      stderrChunks.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;

    let registry: ReturnType<typeof readRegistry>;
    try {
      registry = readRegistry(tmpFile);
    } finally {
      process.stderr.write = original;
    }

    expect(registry).toEqual([{ name: 'a', dir: '/tmp/a', stale_after: '14d' }, { name: 'b', dir: '/tmp/b' }, { name: 'c', dir: '/tmp/c' }]);
    const stderr = stderrChunks.join('');
    expect(stderr).toContain('registry entry 1');
    expect(stderr).toContain('stale_after');
    expect(stderr).not.toContain('registry entry 0');
    expect(stderr).not.toContain('registry entry 2');
  });

  it('warns on stderr naming the index of an entry missing name/dir', () => {
    const tmpFile = path.join(tmpDir('picker-registry-bad-'), 'projects.json');
    fs.writeFileSync(tmpFile, JSON.stringify([{ name: 'a', dir: '/tmp/a' }, { dir: '/tmp/b' }, { name: 'c' }]));

    const stderrChunks: string[] = [];
    const original = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string) => {
      stderrChunks.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;

    let registry: ReturnType<typeof readRegistry>;
    try {
      registry = readRegistry(tmpFile);
    } finally {
      process.stderr.write = original;
    }

    expect(registry).toEqual([{ name: 'a', dir: '/tmp/a' }]);
    const stderr = stderrChunks.join('');
    expect(stderr).toContain('registry entry 1');
    expect(stderr).toContain('registry entry 2');
  });
});
