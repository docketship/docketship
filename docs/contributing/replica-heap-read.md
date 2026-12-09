# Reading a replica's heap

A heap cut measured on a replica that serves no page misses the state a page request builds: the rows service's held page rows and the code that request paths compile. On 2026-11-19 (#3340, one forced GC at age 10:00) a replica with no requests read 166,198,352 B, a replica that answered the row requests below read 182,420,984 B and 177,824,720 B, and the live hub read 187,157,768 B. `scripts/replica-heap-read.ts` sends those requests, so a cut measured on its replica reaches the live hub.

```bash
node --experimental-strip-types scripts/replica-heap-read.ts --dry-run   # prints the request list and the schedule, starts nothing
node --experimental-strip-types scripts/replica-heap-read.ts             # about 10 minutes; needs a built dist/cli.js
```

The run copies `state.sqlite` and `hub.sqlite` from `~/.local/state/docketship` (`--state-dir` names another) into a temporary `HOME`, starts `hub serve` on a free port there, and removes the copy when it ends (`--keep` leaves it). The replica gets the live hub's heap-shaping flags (`--max-old-space-size=768 --max-semi-space-size=1 --no-sparkplug --incremental-derive --snapshot-from-store --threads-from-store --ledger-from-store`) and leaves out `--allow-commands`, `--automation-classes` and `--relay`, so it cannot launch a thread, write to GitHub or take the relay lease. It reads a copy of `~/.config/docketship` with `stateDir` pointed at the temporary directory. The live hub is never signalled or read.

## Request list

The script sends 12 requests with the replica's own token, each answered in full (`$limit=5000` is the page's `PAGE_SIZE`). It sends the list at replica age 0:40 and again at age 3:00.

The overall rows read first, then one read per row section:

```
GET /api/rows?$limit=5000&$skip=0
GET /api/rows?section=needs-you&$limit=5000
GET /api/rows?section=running&$limit=5000
GET /api/rows?section=ready&$limit=5000
GET /api/rows?section=draft&$limit=5000
GET /api/rows?section=waiting&$limit=5000
GET /api/rows?section=held&$limit=5000
GET /api/rows?section=proposed&$limit=5000
GET /api/rows?section=epics&$limit=5000
GET /api/rows?section=snoozed&$limit=5000
GET /api/rows?section=tidy&$limit=5000
GET /api/rows?section=done&$limit=5000
```

`ROW_SECTIONS` in `packages/hub/src/schemas.ts` is the section list, so a new section joins the request list with no edit to the script. #3340 counted 13 requests; the 13th is not recorded there. The page also reads `/api/system/health` beside its rows read, and the script leaves it out because this story names row requests.

## The reading

At age 10:00 the script reads `GET /api/hub-resource/heap` (`heapUsedBytes` before a collection), then `GET /api/hub-resource/heap?gc=true` (after one in-process GC, #3986), and prints:

```
heap before GC N B, after GC M B
```

Compare two readings only from the same data copy hour, the same build and the same age. Replicas with the same flags and requests differed by about 4.6 MB in #3340, so a cut under 5 MB needs a second pair.

## RSS above the heap (#4008)

`heapTotalBytes` leaves out memory the allocator holds. On 2026-11-22 the live hub read 779,616 KB RSS at 42 minutes while a replica that served no page read 433,168 KB at 25:00 (`ps -o rss=`), so a replica with no requests does not show the gap. Three clients that each sent the 12 requests above every 5 seconds took the same replica to 909,360 KB at 25:01 with `heapTotalBytes` at 183,648,256 B. `vmmap -summary <pid>` on that replica listed `MALLOC_MEDIUM` at 295.7 MB resident (112.2 MB more in its `(empty)` regions) with 5.7 MB dirty, and a physical footprint of 465.8 MB: freed response buffers the allocator had not returned.

`GET /api/rows?$limit=5000&$skip=0` answers 5,018,380 B and `section=done` answers 3,938,927 B. Thirty reads of the first raised the replica's RSS from 411,664 KB to 523,984 KB. A standalone server that rebuilt a 2.1 MB JSON body per request grew by 90 MB over 180 reads; one that kept the Buffer grew by 9 MB. `packages/hub/src/rows-body-cache.ts` keeps the last body for each of 16 request paths and returns it while every row object, the row order and the page scalars are as before; the held rows are frozen and reused by identity (#2873), so equal identity is equal bytes. The same 12 requests, 30 times each, raised the replica from 413,120 KB to 446,272 KB with the cache.

`--read-at`, `--clients` and `--interval` (next section) read this RSS and `vmmap` at chosen ages under that polling load, so no hand-written replica run is needed.

## RSS, vmmap and page-poll load

`heapUsedBytes` misses memory the allocator holds after a free. #4008 found the largest RSS holder (freed `/api/rows` bodies in `MALLOC_MEDIUM`) on a replica run by hand. At each `--read-at` age the script prints, before the heap read of that age:

```
rss at age 10:00: N KB
vmmap -summary at age 10:00:
  <the `vmmap -summary <replica pid>` lines>
```

`N` is `/bin/ps -o rss= -p <replica pid>`. `vmmap` exists on macOS only; elsewhere the script prints `vmmap -summary at age 10:00: skipped (not macOS)` and goes on. The heap read's forced GC runs after the RSS and vmmap reads of its age, so a later age (25:00) reads a replica that has had one GC.

With `--clients <n>`, n clients each send the 12 requests every `--interval` seconds from age 0:40 until the last read, as the page does when it polls. The run prints `page-poll load: R rounds of 12 requests, F failed` when it ends; a failed request makes the exit code 1. With no `--clients` the run sends the list at 0:40 and 3:00 only, as #3871 specified. `--dry-run` prints each read and the load line (`page-poll load: 0 clients, interval 5 s` with no load) and starts nothing.

## RSS readings and replica environment (#4033)

`--rss-at 1500,1560,2400` adds an RSS-only read (no `vmmap`) and prints `rss at age M:SS: N KB` at each listed age (whole seconds, ascending), read with `ps -o rss= -p <replica pid>`. `--env KEY=VALUE` (repeatable) adds a variable to the replica's environment, for example `--env MallocSpaceEfficient=1`. Two runs of one build, one with the variable and one without, started together, give a same-age RSS comparison.

## Last-resort collection (#4360)

`--last-resort-every 60` asks the replica for V8's `last-resort` collection (`GET /api/hub-resource/heap?gc=last-resort`, the collection the agent runs after a full read, #4121) after each send and every 60 s from age 0:40 until the last read. The hub answers `collectMs`, the milliseconds that collection took, and the run prints `last-resort collections: N, pause mean M ms, max X ms` at the end. Two replicas of one build started together, one with the flag and one without, each with `--read-at 25:00 --clients 3 --interval 5`, give a same-age RSS comparison and the pause the collection added. The hub starts no such collection on its own.
