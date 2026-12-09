import { EventEmitter } from 'node:events'
import type { T3WorkerChannel } from '../../src/adapters/t3-worker-channel.js'

/**
 * #1102: runs a worker program in-process over a fake port, so a test starts a reader with no worker
 * thread, no file and no socket. The program registers its request handler on the fake parent port;
 * a request posted to the returned channel is delivered to that handler, and each reply the program
 * posts comes back as a `message` event on the channel.
 */
export function inlineWorkerChannel(main: (port: T3WorkerChannel) => void): T3WorkerChannel {
  const replies = new EventEmitter()
  let handle: (message: unknown) => void = () => {}
  const port: T3WorkerChannel = {
    postMessage: (message) => {
      queueMicrotask(() => replies.emit('message', message))
    },
    on: (event, listener) => {
      if (event === 'message') handle = listener as (message: unknown) => void
      else replies.on(event, listener as (argument: unknown) => void)
    },
    once: (event, listener) => {
      if (event === 'message') handle = listener as (message: unknown) => void
      else replies.once(event, listener as (argument: unknown) => void)
    },
    unref: () => {},
    terminate: () => Promise.resolve(1),
  }
  main(port)
  return {
    postMessage: (message) => {
      queueMicrotask(() => handle(message))
    },
    on: (event, listener) => {
      replies.on(event, listener as (argument: unknown) => void)
    },
    once: (event, listener) => {
      replies.once(event, listener as (argument: unknown) => void)
    },
    unref: () => {},
    terminate: () => Promise.resolve(1),
  }
}
