// docketship#4039: keeps the last N lines of a stream that arrives in chunks, so a program that prints megabytes holds N lines and a count, not the stream. Pure: no I/O.

interface LineTail {
  push(chunk: string): void
  /** The kept text: the last `lines` lines, each with its newline, an unterminated last line as it arrived. */
  text(): string
  /** How many whole lines `push` dropped from the front. */
  cut(): number
}

const countNewlines = (text: string): number => {
  let count = 0
  for (let at = text.indexOf('\n'); at !== -1; at = text.indexOf('\n', at + 1)) count += 1
  return count
}

/** A line is the text up to a newline; the text after the last newline is a line when it is not empty. `lines` is at least 1. */
export function createLineTail(lines: number): LineTail {
  const keep = Math.max(1, Math.floor(lines))
  let kept = ''
  let newlines = 0
  let dropped = 0
  return {
    push(chunk) {
      kept += chunk
      newlines += countNewlines(chunk)
      const held = newlines + (kept === '' || kept.endsWith('\n') ? 0 : 1)
      const extra = held - keep
      if (extra <= 0) return
      let at = -1
      for (let i = 0; i < extra; i += 1) at = kept.indexOf('\n', at + 1)
      kept = kept.slice(at + 1)
      newlines -= extra
      dropped += extra
    },
    text: () => kept,
    cut: () => dropped,
  }
}

interface LineSplitter {
  push(chunk: string): void
  /** Passes on the text after the last newline, once the stream has closed. */
  end(): void
}

/** docketship#4373: passes each line of a stream that arrives in chunks to `onLine`, without its newline, so a caller reads the lines `createLineTail` drops. */
export function createLineSplitter(onLine: (line: string) => void): LineSplitter {
  let pending: string[] = []
  return {
    push(chunk) {
      const pieces = chunk.split('\n')
      const last = pieces.pop() ?? ''
      for (const [i, piece] of pieces.entries()) {
        onLine(i === 0 ? pending.join('') + piece : piece)
        if (i === 0) pending = []
      }
      if (last !== '') pending.push(last)
    },
    end() {
      if (pending.length > 0) onLine(pending.join(''))
      pending = []
    },
  }
}
