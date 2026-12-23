// `pnpm lint` runs knip twice. `knip.json` counts a test file as a caller. This config is `knip.json` without tests, so an export that only
// tests call is reported, and so is a file that only tests import. `ignoreExportsUsedInFile` leaves out exports a module also uses itself.
// package.json's `lint` script runs this with `--max-issues 0`: an export that only tests call is un-exported, moved under `tests/helpers/`, or deleted.
import type { KnipConfig } from 'knip'
import base from './knip.json' with { type: 'json' }

const isTest = (pattern: string): boolean => pattern.startsWith('tests/')
const root = base.workspaces['.']
// docketship#4091: the Linear spike has no product caller; its first one removes this entry.
const spikes = ['src/adapters/linear-tracker.ts']

const config: KnipConfig = {
  ...base,
  vitest: false,
  ignoreExportsUsedInFile: true,
  workspaces: {
    ...base.workspaces,
    '.': { ...root, entry: [...root.entry.filter((pattern) => !isTest(pattern)), ...spikes], project: root.project.filter((pattern) => !isTest(pattern)) },
  },
}

export default config
