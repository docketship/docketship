import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { HUB_USAGE } from '../../packages/hub/src/cli.ts'
import { COMMANDS } from '../../src/cli/commands.ts'

const root = join(import.meta.dirname, '..', '..')

const DELETED = [
  'src/app',
  'src/app.ts',
  'src/shell',
  'src/server',
  'src/server.ts',
  'src/sync',
  'src/cli/serve.ts',
  'src/dev.ts',
  'src/limits/peer.ts',
  'src/page/bridge-storage.ts',
  'tsup.dev.config.ts',
  'launchd/restart-bridge.ts',
  'launchd/install-bridge.sh',
  'launchd/update-bridge.ts',
  'launchd/com.docketship.docketship-bridge.plist.template',
  'packages/hub/src/automation-shadow.ts',
  'packages/hub/src/automation-diff.ts',
]

describe('retired bridge code', () => {
  it.each(DELETED)('%s is gone from the tree', (path) => {
    expect(existsSync(join(root, path))).toBe(false)
  })

  it('the hub CLI names no automation shadow flag and no automation-diff command', () => {
    expect(HUB_USAGE).not.toContain('--automation-shadow')
    expect(HUB_USAGE).not.toContain('automation-diff')
  })

  it('the docketship binary has no serve command', () => {
    expect(COMMANDS.map((command) => command.name)).not.toContain('serve')
  })
})
