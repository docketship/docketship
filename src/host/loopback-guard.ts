/** The address a server on this machine calls itself by. */
const LOOPBACK_ADDRESS = '127.0.0.1'
export const LOOPBACK_HOSTNAMES: ReadonlySet<string> = new Set([LOOPBACK_ADDRESS, 'localhost', '[::1]'])

