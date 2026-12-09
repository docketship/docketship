/**
 * #1102: what a worker program and the reader that owns it see of each other — the shape
 * `node:worker_threads`' `Worker` already has, narrowed to what these readers use. A test injects an
 * in-process stand-in, so a reader runs against a fake port with no worker thread, no file and no socket.
 */
export interface T3WorkerChannel {
  postMessage(message: unknown): void
  on(event: 'message' | 'error' | 'exit', listener: (argument: unknown) => void): void
  once(event: 'message' | 'error' | 'exit', listener: (argument: unknown) => void): void
  /** Keeps the main loop from waiting on the worker; the snapshot reader unrefs its worker. */
  unref(): void
  terminate(): Promise<number>
}
