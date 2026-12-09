// The runtime modes a thread can run in (T3's `runtimeMode`). `src/config/config.ts` validates settings against them and `src/core/action-request.ts` validates a launch request.
export const RUNTIME_MODES = ['approval-required', 'auto-accept-edits', 'auto', 'full-access'] as const
