declare module 'feathers-rpc' {
  import type { IncomingMessage, ServerResponse } from 'node:http'

  interface RpcOptions {
    allowedRpcVerbs?: string | string[]
    disableHeader?: boolean
  }

  const parseRpcVerb: (options?: RpcOptions) => (req: IncomingMessage, res: ServerResponse, next: (error?: unknown) => void) => void
  export default parseRpcVerb
}
