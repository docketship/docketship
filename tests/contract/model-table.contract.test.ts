// #1098: the nightly contract run (.github/workflows/contract-nightly.yml, job `model-table`) starts, reports and settles
// one scratch story on each of the six cells of DEFAULT_TABLE and prints one line per cell. The in-process version of
// the same three steps is tests/unit/shell/runtime-merge-lifecycle.test.ts (#1076). A cell on the openrouter lane spends OpenRouter
// credit, so the run needs T3_CONTRACT_MODEL_TABLE=1 on top of the T3 url and token.
import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import { createT3Client } from '../../src/t3/client.js'
import { readAssistantText, readDetail } from '../helpers/model-table-detail.js'
import { cellLine, runCell, tableCells } from '../helpers/model-table-run.js'
import { scratchRepo } from '../helpers/model-table-scratch.js'

const url = process.env.T3_CONTRACT_URL
const token = process.env.T3_CONTRACT_TOKEN
const enabled = url !== undefined && token !== undefined && process.env.T3_CONTRACT_MODEL_TABLE === '1'
const cellTimeoutMs = Number(process.env.T3_CONTRACT_CELL_TIMEOUT_MS ?? 5 * 60_000)

describe.skipIf(!enabled)('the model table settles a scratch story on every cell (#1098)', () => {
  const t3 = createT3Client({ baseUrl: url ?? '', token: token ?? '' })
  let projectId = ''

  // beforeAll, not an `it`: the repo is every thread's workspace root and must outlive the test that registers it.
  beforeAll(async () => {
    const root = scratchRepo()
    projectId = randomUUID()
    await t3.createProject({ commandId: randomUUID(), projectId, title: 'picker model table', workspaceRoot: root, createdAt: new Date().toISOString() })
  })

  it.each(tableCells())('%s starts, reports and settles', async (cell, selection) => {
    const result = await runCell(
      { t3, projectId, newId: randomUUID, now: Date.now, sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)), timeoutMs: cellTimeoutMs, pollMs: 2_000, detail: (threadId) => readDetail(url ?? '', token ?? '', threadId), assistantText: (threadId) => readAssistantText(url ?? '', token ?? '', threadId) },
      cell,
      selection,
    )
    process.stdout.write(`${cellLine(result)}\n`)
    expect(result.failure).toBeUndefined()
    expect(result).toMatchObject({ started: true, reported: true, settled: true })
  }, cellTimeoutMs + 60_000)
})
