// DAEMON-12: reads of git refs that start no process. A rescan asks for the same few refs
// (origin/develop, local develop, refs/heads/story/*) of every repo every poll; `git rev-parse`
// and `git for-each-ref` each cost a fork and exec. Refs live in plain files (a loose file per
// ref, plus `packed-refs`), so these read them directly.
//
// Every function returns `null` when it cannot answer (no repo found, a reftable repo, an
// unreadable file, a symbolic ref loop). `null` means "ask git", never "the ref does not exist":
// callers fall back to the git command they used before.

import fs from 'node:fs';
import path from 'node:path';

const OBJECT_ID_RE = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const MAX_SYMREF_DEPTH = 5;

/** Reads a ref file's text, and throws as `fs.readFileSync` does. A test passes one that counts. */
export type RefFileReader = (file: string) => string;
const readRefFile: RefFileReader = (file) => fs.readFileSync(file, 'utf8');

/** The git dir of the checkout holding `start` (a linked worktree's own dir, holding its `HEAD` and `index`), found by walking up. */
function findGitDir(start: string): string | null {
  let dir = path.resolve(start);
  for (;;) {
    const dotGit = path.join(dir, '.git');
    let stat: fs.Stats | undefined;
    try {
      // docketship#197: a level with no `.git` answers undefined, with no ENOENT error built; a checkout that does not exist walks every level to `/` on each read.
      stat = fs.statSync(dotGit, { throwIfNoEntry: false });
    } catch {
      // not here; try the parent
    }
    if (stat?.isDirectory()) return dotGit;
    if (stat?.isFile()) {
      const match = /^gitdir:\s*(.+?)\s*$/m.exec(readText(dotGit) ?? '');
      return match?.[1] === undefined ? null : path.resolve(dir, match[1]);
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** The repo's common git dir (the one holding `refs/` and `packed-refs`), found by walking up from `start`. */
function walkToCommonGitDir(start: string): string | null {
  const gitDir = findGitDir(start);
  return gitDir === null ? null : commonDirOf(gitDir);
}

/**
 * Per start directory, the common git dir the last walk found. The hub reads the same few checkouts' refs on every rows read,
 * and the walk costs one `statSync` (and its `Stats`) per directory level (#2822). Only a found dir is kept: a directory with no
 * repo yet is walked again. Each ref lookup stats its file, so a moved ref is seen at once.
 */
const commonDirs = new Map<string, string>();

/**
 * Runs `answer` on the common git dir of `start`. A memoed dir that answers `null` is kept while it still holds a `HEAD` (the ref is
 * unknown, which is not a moved repo); one that lost it is dropped and walked again.
 */
function withCommonDir(start: string, answer: (commonDir: string) => string | null): string | null {
  const key = path.resolve(start);
  const memo = commonDirs.get(key);
  if (memo !== undefined) {
    const found = answer(memo);
    if (found !== null || fs.existsSync(path.join(memo, 'HEAD'))) return found;
    commonDirs.delete(key);
  }
  const walked = walkToCommonGitDir(key);
  if (walked === null) return null;
  commonDirs.set(key, walked);
  return answer(walked);
}

function readText(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

/** A linked worktree's git dir points at the common dir through a `commondir` file; a plain repo's git dir is the common dir. */
function commonDirOf(gitDir: string): string | null {
  if (fs.existsSync(path.join(gitDir, 'reftable'))) return null;
  const pointer = readText(path.join(gitDir, 'commondir'))?.trim();
  return pointer ? path.resolve(gitDir, pointer) : gitDir;
}

/** The facts of a ref file that change when git rewrites it: git writes a lock file and renames it over the old one, so a rewrite gives the path a new inode. */
type FileVersion = Pick<fs.Stats, 'ino' | 'size' | 'mtimeMs'>;
const sameVersion = (held: FileVersion, now: FileVersion): boolean => held.ino === now.ino && held.size === now.size && held.mtimeMs === now.mtimeMs;
const versionOf = ({ ino, size, mtimeMs }: fs.Stats): FileVersion => ({ ino, size, mtimeMs });

/**
 * docketship#2873: per common dir, the file's inode, size and mtime when it was read. git rewrites the file through a lock file and a rename, so a rewrite gives it a new inode;
 * a lookup costs one `statSync` while the file is unchanged.
 * docketship#2935: the file's refs are not kept (a repo with 40,000 packed refs held 1.6 MB on the live hub, for the few refs the hub asks about). `found` holds the answer for each ref asked
 * since the file last changed, and a ref not asked yet reads the file once and scans it for that one name.
 */
/** The most answers one file version keeps; the table empties at that count, so a caller that asks about many refs holds a few KB, not the file. */
const PACKED_ANSWERS_MAX = 1000;
const packedFiles = new Map<string, FileVersion & { found: Map<string, string | null> }>();

/**
 * The object id `packed-refs` holds for `ref`; null when the file has no such ref, or when it cannot be read (the caller then asks git).
 * A read of the file answers `wanted` too (the refs the caller may ask next), so one read serves them all.
 */
function packedRef(commonDir: string, ref: string, wanted: readonly string[], read: RefFileReader): string | null {
  const file = path.join(commonDir, 'packed-refs');
  let stat: fs.Stats | undefined;
  try {
    // docketship#197: a repo with no `packed-refs` answers undefined, with no ENOENT error built.
    stat = fs.statSync(file, { throwIfNoEntry: false });
  } catch {
    stat = undefined;
  }
  if (stat === undefined) {
    packedFiles.delete(commonDir);
    return null;
  }
  let held = packedFiles.get(commonDir);
  if (held === undefined || !sameVersion(held, stat)) {
    held = { ...versionOf(stat), found: new Map() };
    packedFiles.set(commonDir, held);
  }
  const known = held.found.get(ref);
  if (known !== undefined) return known;
  let text: string;
  try {
    text = read(file);
  } catch {
    packedFiles.delete(commonDir);
    return null;
  }
  if (held.found.size >= PACKED_ANSWERS_MAX) held.found.clear();
  for (const name of wanted) held.found.set(name, scanPackedRef(text, name));
  const sha = scanPackedRef(text, ref);
  held.found.set(ref, sha);
  return sha;
}

/** The id on the line `<id> <ref>` of a `packed-refs` text, or null. A `#` header and a `^` peeled line never match, since neither holds ` <ref>` at its end. */
function scanPackedRef(text: string, ref: string): string | null {
  const needle = ` ${ref}\n`;
  const hay = text.endsWith('\n') ? text : `${text}\n`;
  let at = hay.lastIndexOf(needle);
  while (at >= 0) {
    const lineStart = hay.lastIndexOf('\n', at) + 1;
    const id = hay.slice(lineStart, at);
    // A slice of the file's text would keep the whole text alive; the id is copied out.
    if (id !== '' && !id.startsWith('#') && !id.startsWith('^') && !id.includes(' ')) return Buffer.from(id, 'latin1').toString('latin1');
    at = at === 0 ? -1 : hay.lastIndexOf(needle, at - 1);
  }
  return null;
}

/** docketship#4362: per loose ref file, its text at one version, so a lookup of an unchanged file costs one `statSync` and no read. */
const looseFiles = new Map<string, FileVersion & { text: string }>();

/** The text of the loose file for `ref`; undefined when there is none, null when it cannot be read. */
function readLooseRef(commonDir: string, ref: string, read: RefFileReader = readRefFile): string | null | undefined {
  const file = path.join(commonDir, ref);
  try {
    // A packed or absent ref has no loose file. `throwIfNoEntry: false` answers that without building an ENOENT error.
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    if (stat === undefined) {
      looseFiles.delete(file);
      return undefined;
    }
    const held = looseFiles.get(file);
    if (held !== undefined && sameVersion(held, stat)) return held.text;
    const text = read(file).trim();
    looseFiles.set(file, { ...versionOf(stat), text });
    return text;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? undefined : null;
  }
}

function resolveRef(commonDir: string, ref: string, depth: number, wanted: readonly string[], read: RefFileReader): string | null {
  if (depth > MAX_SYMREF_DEPTH) return null;
  const loose = readLooseRef(commonDir, ref, read);
  if (loose === null) return null;
  if (loose !== undefined) {
    if (OBJECT_ID_RE.test(loose)) return loose;
    const target = /^ref:\s*(\S+)$/.exec(loose)?.[1];
    return target === undefined ? null : resolveRef(commonDir, target, depth + 1, wanted, read);
  }
  return packedRef(commonDir, ref, wanted, read);
}

/** The object id of the first of `refs` (full names such as `refs/remotes/origin/develop`) that resolves in the repo holding `dir`, or `null` when none is known here. A later ref is looked up only when each earlier one is unknown. */
export function readFirstRef(dir: string, refs: readonly string[], read: RefFileReader = readRefFile): string | null {
  return withCommonDir(dir, (commonDir) => {
    for (const ref of refs) {
      const sha = resolveRef(commonDir, ref, 0, refs, read);
      if (sha !== null) return sha;
    }
    return null;
  });
}
