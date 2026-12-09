// The harness-agnostic surface: callers import the seam from here and never from `src/t3/`.
export { createClaudeCodeHarness } from './claude-code/index.js'
export { createT3Harness } from './t3/index.js'
export type { HarnessSessionSnapshot, SessionHarness } from './types.js'
