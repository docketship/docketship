import { join } from 'node:path'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { createSqliteStateStore } from '../../../src/state/sqlite-state-store.js'
import { tmpDir } from '../../helpers/tmp.js'
import { describeStateStoreContract } from '../../helpers/state-store-contract.js'

describeStateStoreContract('memory', () => createMemoryStateStore())
// reqts/shared-state-consolidation.md section 3: the backend a bridge with no shared store URL runs on, in place of picker.db.
describeStateStoreContract('sqlite', () => createSqliteStateStore({ path: join(tmpDir('sqlite-state-store-'), 'state.db') }))
