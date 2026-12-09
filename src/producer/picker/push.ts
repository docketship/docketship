import { defaultT3DbPath } from '../../t3/db.js';
import { readT3Threads, type T3Thread } from '../common/t3db.js';

/** Every T3 thread across all projects, or `[]` when the state db is unreadable (T3 not installed/running). */
export function readAllT3Threads(dbPath = defaultT3DbPath()): T3Thread[] {
  const result = readT3Threads(dbPath);
  if (!result.ok) {
    process.stderr.write(`picker: T3 state unreadable, no running/review overlay: ${result.reason}\n`);
    return [];
  }
  return result.threads;
}
