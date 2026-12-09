// #1098: the scratch git repo every probe thread of the nightly model-table run uses as its workspace root. Call it from
// beforeAll: tmpDir removes a directory made inside an `it` when that `it` ends, and T3 then fails each thread with
// ProviderWorkspaceMissingError.
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { git } from './git-fixture.js'
import { tmpDir } from './tmp.js'

export function scratchRepo(): string {
  const root = tmpDir('picker-model-table-')
  git(root, 'init')
  git(root, 'config', 'user.email', 'contract-test@example.com')
  git(root, 'config', 'user.name', 'Contract Test')
  writeFileSync(join(root, 'README.md'), '# model table probe\n')
  git(root, 'add', 'README.md')
  git(root, 'commit', '-m', 'initial commit')
  return root
}
