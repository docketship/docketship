// #2687: the machine's tailnet IPv4 addresses, which the hub maps a viewer's address to. The filter is pure; `realTailnetAddresses` is the adapter that reads the interfaces.
import { networkInterfaces } from 'node:os'

/** True for an IPv4 address in the tailnet's 100.64.0.0/10 range (100.64.0.0 to 100.127.255.255). */
const isTailnetAddress = (address: string): boolean => {
  const parts = address.split('.').map(Number)
  return parts.length === 4 && parts.every((n) => Number.isInteger(n) && n >= 0 && n <= 255) && parts[0] === 100 && (parts[1] ?? 0) >= 64 && (parts[1] ?? 0) <= 127
}

interface InterfaceAddress {
  family: string | number
  address: string
  internal: boolean
}

/** The tailnet IPv4 addresses among the interfaces `os.networkInterfaces()` returns. */
export const tailnetAddressesOf = (interfaces: Readonly<Record<string, ReadonlyArray<InterfaceAddress> | undefined>>): string[] =>
  Object.values(interfaces)
    .flatMap((list) => list ?? [])
    .filter((entry) => (entry.family === 'IPv4' || entry.family === 4) && !entry.internal && isTailnetAddress(entry.address))
    .map((entry) => entry.address)

/** The adapter: this machine's interfaces now. */
export const realTailnetAddresses = (): string[] => tailnetAddressesOf(networkInterfaces())
