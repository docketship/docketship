// docketship#3306: reads `tailscale serve status --json` for the https mapping `docketship uninstall` removes. No I/O.

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * True when the status holds an https listener on `port` whose handlers proxy to a service on this machine at the same port
 * (`tailscale serve --bg --https=<port> http://localhost:<port>`, the line `docketship` prints for the hub). Another tool's mapping on that port, or one to a different local port, is not the hub's.
 */
export function servesLocalPort(statusJson: string, port: number): boolean {
  let status: unknown
  try {
    status = JSON.parse(statusJson)
  } catch {
    return false
  }
  if (!isRecord(status) || !isRecord(status.Web)) return false
  const target = new RegExp(`^https?://(localhost|127\\.0\\.0\\.1):${port}(/.*)?$`)
  return Object.entries(status.Web).some(([hostPort, site]) => {
    if (!hostPort.endsWith(`:${port}`) || !isRecord(site) || !isRecord(site.Handlers)) return false
    const proxies = Object.values(site.Handlers).flatMap((handler) => (isRecord(handler) && typeof handler.Proxy === 'string' ? [handler.Proxy] : []))
    return proxies.length > 0 && proxies.every((proxy) => target.test(proxy))
  })
}
