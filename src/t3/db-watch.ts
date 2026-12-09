// LIVE-1 (#31): a write to T3's SQLite database wakes the bridge, so a thread starting on a PR's branch reaches
// the page in well under a second instead of at the next 30-second reconcile. `fs.watch` on the database's
// directory sees the main file and its `-wal` and `-shm` siblings; the 30-second poll stays as the backstop
// for a watcher that goes quiet. A writer that keeps its WAL connection open (T3 does) appends to the `-wal`
// file without a directory event (checked on this Mac, DS-896), so a 500 ms stat poll on it covers those
// writes. #2119: the poll's baseline is a `statSync` taken before `watchT3Db` returns, so the watcher is ready on
// return; `fs.watchFile` took its first stat on the libuv threadpool, and under load a write that landed first
// became the baseline and never signalled. The first write of a burst starts a derive after 50 ms; writes that land
// during the following second coalesce into one trailing derive, so a burst starts at most 2 derives.
import { statSync, watch, type FSWatcher } from 'node:fs';
import { basename, dirname } from 'node:path';
import { errorMessage } from '../util/errors.js'

const DEBOUNCE_MS = 50;
const COOLDOWN_MS = 1000;
const WAL_POLL_MS = 500;

/** #1148: test seam for the watcher's cadence. Default: the production values above. */
export interface WatchT3DbOptions {
  debounceMs?: number;
  cooldownMs?: number;
  walPollMs?: number;
}

/** Calls `onChange` 50 ms after the first write of a burst, then once more after the cooldown if writes landed meanwhile. Ready on return: a write after it returns signals. Returns a stop function; a missing directory returns a no-op. */
export function watchT3Db(dbPath: string, onChange: () => void, warn: (message: string) => void = () => undefined, options: WatchT3DbOptions = {}): () => void {
  const debounceMs = options.debounceMs ?? DEBOUNCE_MS;
  const cooldownMs = options.cooldownMs ?? COOLDOWN_MS;
  const walPollMs = options.walPollMs ?? WAL_POLL_MS;
  const base = basename(dbPath);
  let timer: ReturnType<typeof setTimeout> | null = null;
  let cooling = false;
  let dirty = false;
  const fire = (): void => {
    cooling = true;
    dirty = false;
    onChange();
    timer = setTimeout(() => {
      cooling = false;
      timer = null;
      if (dirty) fire();
    }, cooldownMs);
  };
  const onWrite = (): void => {
    if (cooling) {
      dirty = true;
      return;
    }
    if (timer !== null) return;
    timer = setTimeout(fire, debounceMs);
  };
  const walPath = `${dbPath}-wal`;
  let watcher: FSWatcher;
  try {
    watcher = watch(dirname(dbPath), (_event, filename) => {
      if (filename !== null && !String(filename).startsWith(base)) return;
      onWrite();
    });
  } catch (err) {
    warn(`[t3-watch] not watching ${dbPath}, the reconcile poll covers it: ${errorMessage(err)}`);
    return () => undefined;
  }
  watcher.on('error', (err) => warn(`[t3-watch] ${err.message}`));
  // A missing or unreadable -wal reads as a zeroed stat, so the first -wal write also reads as a change.
  const walStat = (): { mtimeMs: number; size: number } => {
    try {
      const stat = statSync(walPath, { throwIfNoEntry: false });
      if (stat !== undefined) return { mtimeMs: stat.mtimeMs, size: stat.size };
    } catch {
      // The directory watch and the reconcile poll cover a -wal this process cannot stat.
    }
    return { mtimeMs: 0, size: 0 };
  };
  let wal = walStat();
  const walPoll = setInterval(() => {
    const cur = walStat();
    if (cur.mtimeMs !== wal.mtimeMs || cur.size !== wal.size) onWrite();
    wal = cur;
  }, walPollMs);
  walPoll.unref();
  return () => {
    clearInterval(walPoll);
    if (timer !== null) clearTimeout(timer);
    timer = null;
    watcher.close();
  };
}
