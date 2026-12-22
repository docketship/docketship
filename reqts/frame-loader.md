# Wall frame loader and preview

Status: live

The wall frame always runs the newest page that works, and a checkout can put its own page on the real frame without a merge.

## Why

The code that looked for a new build was part of the page, so a build that crashed on start could never be replaced. The version id also covered only `index.html`, which every build writes the same.

## Loader

`GET /` answers `index.html` with the loader inside it (`src/frame/page/loader.ts`), never cached. The loader shares no code with the page.

- It asks `GET /version` for the current id every 15 s and reloads when that is not the build running.
- It loads the build from `/b/<id>/app.js` and `/b/<id>/app.css`. An id is a hash of the files, so an address never changes its content and a cache can never hold an old page.
- The page calls `window.frameDrawn()` each time it has drawn. A build that draws nothing for 30 s is set aside for 10 min, and the frame runs the last build that drew.
- A newer build is taken at once, whatever was set aside.
- Files that do not arrive are the network's fault: the loader reloads after 5 s and sets nothing aside.
- A page that drew and then stops drawing for 2 min is reloaded.

A script stuck in an endless loop blocks the loader too; the loader does not cover that.

## Server

The server keeps the last three builds in `~/.local/state/docketship/frame-builds/`, so a frame can go back to one after a restart. While the updater rewrites `dist`, the last complete build stands.

## Preview

`docketship frame preview` runs in a checkout. It builds `src/frame/page/`, sends the files to `POST /preview`, and sends them again on each save. The page reads live data. A build that fails is printed, and the last good draft stays up.

- `DELETE /preview` ends it (Ctrl-C), and the server ends it an hour after the last save.
- Both routes need the kiosk token. A preview holds at most 2 MB and stays in memory.
- The frame server is taken to be on the hub's host; `--to` names another.
- A preview changes the page only. A change to `board.ts` or another server file needs a deploy.

## Boot

The kiosk app on the frame is its home screen, so it starts at power-on, and it retries every 5 s while the server cannot be reached.

## Tests

`tests/browser/frame-loader.test.ts` runs the built loader in Chromium against the frame server through a good build, a crashing build and its fix, and an outage.
