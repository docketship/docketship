// docketship#2203: the equivalence sweeps are CPU-bound. They take about 1 s unloaded and about 21 s with 125 busy processes on 18 cores
// (`nice -n 10 --maxWorkers=2`), so the node project's 60 s limit leaves a 3x margin that a full run at load average 130 to 140 used up.
// A sweep that exceeds this limit is hung or has grown by orders of magnitude, and the input-count bounds in each sweep catch the growth.
export const SWEEP_TIMEOUT_MS = 300_000
