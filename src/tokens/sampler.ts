// FRAME-14 (#1728): the `cswap list` runner behind the agent's token samples (packages/agent/src/sampling-live.ts).
import { runCswapList } from '../adapters/cswap-list.js'

/** The production runner (`runCswapList` blocks a token refresh, #3654); the test harness's env port rejects programs, so no test reaches the real binary. */
export async function realCswapList(): Promise<string> {
  return runCswapList()
}
