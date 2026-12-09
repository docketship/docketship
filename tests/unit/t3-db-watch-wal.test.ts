// A separate process that keeps its WAL connection open (as T3 does) appends to `<db>-wal` without changing the
// directory listing, so `fs.watch(dir)` stays silent (checked on this Mac, DS-896). This test uses real fs and timers.
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { watchT3Db } from '../../src/t3/db-watch.js';
import { tmpDir } from '../helpers/tmp.js';

const WRITER = `
import { DatabaseSync } from 'node:sqlite';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const db = new DatabaseSync(process.argv[2]);
db.prepare('INSERT INTO t VALUES (?)').run(1);
await sleep(400);
db.prepare('INSERT INTO t VALUES (?)').run(2);
console.log('wrote ' + Date.now());
// The sleep after the logged insert must outlive the test's own 1.5 s wait below, so the writer is still alive when exitedAt is read.
await sleep(2500);
db.close();
`;

describe('watchT3Db with a writer that keeps its WAL connection open', () => {
  let dir = '';

  it('fires within 1.5 s of an insert, before the writer exits', async () => {
    dir = tmpDir('ds896-wal-');
    const dbPath = join(dir, 'state.sqlite');
    const setup = new DatabaseSync(dbPath);
    setup.exec('PRAGMA journal_mode=WAL');
    setup.exec('CREATE TABLE t (x)');
    setup.close();
    const script = join(dir, 'writer.mjs');
    writeFileSync(script, WRITER);

    const fired: number[] = [];
    const stop = watchT3Db(dbPath, () => fired.push(Date.now()));
    const child = spawn(process.execPath, [script, dbPath], { stdio: ['ignore', 'pipe', 'inherit'] });
    let exitedAt = 0;
    child.on('exit', () => { exitedAt = Date.now(); });
    try {
      const insertedAt = await new Promise<number>((resolve, reject) => {
        child.stdout.on('data', (chunk: Buffer) => {
          const match = /wrote (\d+)/.exec(String(chunk));
          if (match) resolve(Number(match[1]));
        });
        child.on('error', reject);
      });
      await new Promise((r) => setTimeout(r, 1500));
      const after = fired.filter((t) => t >= insertedAt);
      expect(after.length).toBeGreaterThan(0);
      expect(after[0]! - insertedAt).toBeLessThanOrEqual(1500);
      expect(exitedAt).toBe(0);
    } finally {
      stop();
      child.kill();
    }
  }, 15_000);
});
