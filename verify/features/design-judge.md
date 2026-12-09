# Design judge panel

`docketship design judge <dir>` scores each PNG in a directory with five personas and writes a JSON report beside it. Spec: `reqts/design-judge.md`.

## Covers

- subcommands: design

## Sub-features

- `design judge <dir> [--config <path>]` reads every `*.png` in `<dir>`, asks each persona (`james-phone`, `wall-display`, `new-t3-user`, `accessibility-reviewer`, `visual-designer`) for a score from 1 to 10 and findings tied to a screen region, and writes `<name>.judge.json` with the scores and their mean. The judge command is `designJudge.command` in the config, else `claude -p --model claude-sonnet-5-5` with the Read tool on `<dir>`. A screenshot with a failed persona gets no report and the exit code is 1.

## How to get to it (user's view)

A terminal runs `docketship design judge ./shots` after the render command has written the PNGs there.

## Journeys

- rows-render: rows >= 1
