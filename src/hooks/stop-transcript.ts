// Transcript readers for Stop hooks: parse a Claude Code JSONL transcript tail and find the current turn.
// Copied from the confirm-gate module of a retired tool; docketship#587.
import fs from 'node:fs'

export interface ContentBlock {
  type: string
  text?: string
  name?: string
  [key: string]: unknown
}

export interface TranscriptEntry {
  type?: string
  isMeta?: boolean
  message?: { role?: string; content?: string | ContentBlock[] }
  [key: string]: unknown
}

export interface StopHookInput {
  transcript_path?: string
  stop_hook_active?: boolean
  [key: string]: unknown
}

const MAX_TAIL_BYTES = 256 * 1024

function hasTextBlock(content: string | ContentBlock[] | undefined): boolean {
  if (typeof content === 'string') return content.trim().length > 0
  if (Array.isArray(content)) {
    return content.some((b) => b.type === 'text' && typeof b.text === 'string' && b.text.trim().length > 0)
  }
  return false
}

/** A real human prompt: a `user` entry that is not hook or skill injected (`isMeta`) and carries a text block. */
function isRealHumanUserMessage(entry: TranscriptEntry): boolean {
  return entry.type === 'user' && entry.isMeta !== true && hasTextBlock(entry.message?.content)
}

/** Every entry after the last real human prompt; the whole transcript when none is found (a truncated tail read). */
export function findCurrentTurn(entries: TranscriptEntry[]): TranscriptEntry[] {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]
    if (entry !== undefined && isRealHumanUserMessage(entry)) return entries.slice(i + 1)
  }
  return entries
}

export function parseTranscriptEntries(raw: string): TranscriptEntry[] {
  const entries: TranscriptEntry[] = []
  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      entries.push(JSON.parse(trimmed) as TranscriptEntry)
    } catch {
      // A cut-off line at the tail-read boundary, or any malformed line, is skipped.
    }
  }
  return entries
}

/** The last `maxBytes` of the transcript file, without the partial first line an offset read leaves. */
export function readTranscriptTail(filePath: string, maxBytes: number = MAX_TAIL_BYTES): string {
  const size = fs.statSync(filePath).size
  const start = Math.max(0, size - maxBytes)
  const length = size - start
  const fd = fs.openSync(filePath, 'r')
  try {
    const buf = Buffer.alloc(length)
    fs.readSync(fd, buf, 0, length, start)
    let text = buf.toString('utf8')
    if (start > 0) {
      const nl = text.indexOf('\n')
      text = nl === -1 ? '' : text.slice(nl + 1)
    }
    return text
  } finally {
    fs.closeSync(fd)
  }
}
