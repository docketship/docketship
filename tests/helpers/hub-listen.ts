import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'

/** The address every hub test dials. */
export const HUB_TEST_HOST = '127.0.0.1'

export interface ListeningHub {
  server: Server
  port: number
  /** `http://127.0.0.1:<port>`, the address the hub listens on. */
  base: string
}

/**
 * #2074: starts a test hub on a free port of `127.0.0.1`. A hub on the wildcard address shares its port on macOS: another process can bind
 * `127.0.0.1` on that port, and the kernel hands it the test's `127.0.0.1` requests, so a hub with another bearer token answers 401.
 */
export async function listenHub(app: { listen(port: number, host: string): Promise<Server> }): Promise<ListeningHub> {
  const server = await app.listen(0, HUB_TEST_HOST)
  // With a host argument the socket can bind after `listen` returns, so the port is read on `listening`.
  if (!server.listening) await new Promise<void>((resolve, reject) => { server.once('listening', resolve); server.once('error', reject) })
  const { port } = server.address() as AddressInfo
  return { server, port, base: `http://${HUB_TEST_HOST}:${port}` }
}
