// docketship#2890: the numbers a machine admits a new thread by when Settings saves none. Shared by the hub's pick (`packages/hub/src/launch-machine.ts`) and the Settings Limits card's placeholders.

/** A machine admits a new thread while its load per core (pending starts included) is under this. */
export const DEFAULT_ADMIT_LOAD_PER_CORE = 0.7
/** A machine admits a new thread while it has at least this many GB of free memory. */
export const DEFAULT_MIN_FREE_MEMORY_GB = 4
/** docketship#3005: a machine whose agent reports measured CPU busy time admits a new thread while the share of CPU time not idle over the last 60 s (pending starts included) is under this. */
export const DEFAULT_ADMIT_CPU_BUSY = 0.75
/** docketship#3446: minutes a thread's pending question may wait before the hub parks the thread. The Settings limits card (docketship#3451) shows it as the field's placeholder. */
export const DEFAULT_PARK_AFTER_MINUTES = 30
