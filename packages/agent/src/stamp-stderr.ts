/** #4626: the agent's stderr log (`docketship-agent.stderr.log`) carries a time on each line. `console.warn` in the live modules and the CLI's `err` both end at
 * `stream.write`, so one wrapper there stamps all of them. A line split across two writes is stamped once, at its start; a blank line stays blank. */
export function stampStderr(stream: Pick<NodeJS.WriteStream, 'write'>, now: () => Date): () => void {
  const original = stream.write
  const stamp = createLineStamper(now)
  stream.write = ((chunk: string | Uint8Array, ...rest: unknown[]): boolean => {
    const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
    return (original as (...args: unknown[]) => boolean).call(stream, stamp(text), ...rest)
  }) as typeof stream.write
  return () => {
    stream.write = original
  }
}

/** docketship#4712: a stamper for text that arrives in chunks. Each line gets the time at its start; a line split across two chunks is stamped once; a blank line stays blank. */
export function createLineStamper(now: () => Date): (text: string) => string {
  let atLineStart = true
  return (text) => {
    let out = ''
    for (const piece of text.split(/(?<=\n)/)) {
      out += atLineStart && piece !== '\n' ? `${now().toISOString()} ${piece}` : piece
      atLineStart = piece.endsWith('\n')
    }
    return out
  }
}
