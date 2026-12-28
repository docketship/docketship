interface ToolCall {
  name: string
  /** The shell command of a Bash call; null for every other tool. */
  command: string | null
  result: string
}

export interface Transcript {
  calls: ToolCall[]
  finalText: string
  turns: number
  costUsd: number
  /** False when the stream ended with no result line, or the result line reports an error. */
  completed: boolean
}

const record = (value: unknown): Record<string, unknown> | null => (value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null)

function textOf(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map((block) => { const text = record(block)?.text; return typeof text === 'string' ? text : '' }).join('\n')
}

/** Reads the output of `claude -p --output-format stream-json --verbose`. */
export function parseTranscript(stream: string): Transcript {
  const calls: ToolCall[] = []
  const byId = new Map<string, ToolCall>()
  const transcript: Transcript = { calls, finalText: '', turns: 0, costUsd: 0, completed: false }
  for (const text of stream.split('\n')) {
    if (!text.startsWith('{')) continue
    let line: Record<string, unknown> | null
    try {
      line = record(JSON.parse(text))
    } catch {
      continue
    }
    if (!line) continue
    const content = record(line.message)?.content
    if (line.type === 'assistant' && Array.isArray(content)) {
      for (const raw of content) {
        const block = record(raw)
        if (block?.type !== 'tool_use' || typeof block.name !== 'string') continue
        const command = record(block.input)?.command
        const call: ToolCall = { name: block.name, command: block.name === 'Bash' && typeof command === 'string' ? command : null, result: '' }
        calls.push(call)
        if (typeof block.id === 'string') byId.set(block.id, call)
      }
    } else if (line.type === 'user' && Array.isArray(content)) {
      for (const raw of content) {
        const block = record(raw)
        if (block?.type !== 'tool_result' || typeof block.tool_use_id !== 'string') continue
        const call = byId.get(block.tool_use_id)
        if (call) call.result = textOf(block.content)
      }
    } else if (line.type === 'result') {
      transcript.finalText = typeof line.result === 'string' ? line.result : ''
      transcript.turns = typeof line.num_turns === 'number' ? line.num_turns : 0
      transcript.costUsd = typeof line.total_cost_usd === 'number' ? line.total_cost_usd : 0
      transcript.completed = line.is_error !== true
    }
  }
  return transcript
}
