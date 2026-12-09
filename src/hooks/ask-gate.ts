// PreToolUse hook on AskUserQuestion (reqts/question-tiers.md, behaviors 5 and 6).
// Denies a question that would reach the owner without the context they need, or that Tier 0/1 says Claude decides itself.
// T3 often shows the owner only a one-line summary of chat text written before a tool call, so the context lives in the question text itself.
// The rules are regexes and a transcript read (no LLM), so a deny is reproducible. Rule logic is the pure `evaluateAskGate`.
// Deny: prints a PreToolUse `permissionDecision: deny` naming the rule. Allow: prints nothing. Any error allows (fail open).
// The same question text is denied at most twice per session; the third call is allowed with `additionalContext`.
// Run as `docketship hook ask-gate`; hooks/ask-gate.sh is the shim ~/.claude/hooks links to.
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { findCurrentTurn, parseTranscriptEntries, readTranscriptTail, type ContentBlock, type TranscriptEntry } from './stop-transcript.js'
import { writeJson } from '../state/json-file.js'
import { evaluateAskGate, type AskQuestion, type MergeVerdictWord } from '../core/ask-gate.js'
import type { Owner } from '../core/owner.js'
import { readAskGateConfig } from '../config/owner-boot.js'

const HEAD_BYTES = 64 * 1024

// ---- transcript facts ----

function textBlocks(content: string | ContentBlock[] | undefined): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map((b) => (b.type === 'text' && typeof b.text === 'string' ? b.text : '')).join('')
}

/** Assistant text blocks of the current turn, joined by blank lines. */
function visibleTextOf(entries: TranscriptEntry[]): string {
  return findCurrentTurn(entries)
    .filter((e) => e.type === 'assistant')
    .map((e) => textBlocks(e.message?.content))
    .filter((t) => t.length > 0)
    .join('\n\n')
}

const POLICY_MERGE_TRUE = /^Policy: merge=true\b/m

function policyMergeTrue(entries: TranscriptEntry[]): boolean {
  return entries.some((e) => e.type === 'user' && POLICY_MERGE_TRUE.test(textBlocks(e.message?.content)))
}

const MERGE_LINE = /^Merge: (allowed|held)\b/gm

/** #818: the verdict word of the last `Merge:` line in a user message, in transcript order; `null` when no user message has one. */
function newestMergeVerdict(entries: TranscriptEntry[]): MergeVerdictWord | null {
  let newest: MergeVerdictWord | null = null
  for (const e of entries) {
    if (e.type !== 'user') continue
    for (const m of textBlocks(e.message?.content).matchAll(MERGE_LINE)) newest = m[1] === 'held' ? 'held' : 'allowed'
  }
  return newest
}

function readTranscriptHead(filePath: string, maxBytes: number = HEAD_BYTES): string {
  const fd = fs.openSync(filePath, 'r')
  try {
    const buf = Buffer.alloc(maxBytes)
    const n = fs.readSync(fd, buf, 0, maxBytes, 0)
    const text = buf.subarray(0, n).toString('utf8')
    // A head cut mid-line leaves a partial last line; parseTranscriptEntries skips it.
    return text
  } finally {
    fs.closeSync(fd)
  }
}

// ---- loop cap state ----

function questionHash(questions: AskQuestion[]): string {
  return createHash('sha1').update(questions.map((q) => q.question).join('\n')).digest('hex')
}

function stateFile(stateDir: string, sessionId: string): string {
  return path.join(stateDir, `${sessionId.replace(/[^\w.-]/g, '_') || 'session'}.json`)
}

function readCounts(file: string): Record<string, number> {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'))
    return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, number>) : {}
  } catch {
    return {}
  }
}

// ---- CLI ----

export interface AskGateIo {
  readStdin(): string
  readTail(path: string): string
  readHead(path: string): string
  stateDir: string
  /** docketship#3293: the config's `owner` and `askGate.triggers`; absent keys read as the process's owner and no triggers. */
  readConfig?(): { owner?: Owner | undefined; triggers?: readonly string[] | undefined }
  out(text: string): void
  err(text: string): void
}

const processIo: AskGateIo = {
  readStdin: () => fs.readFileSync(0, 'utf8'),
  readTail: (p) => readTranscriptTail(p),
  readHead: (p) => readTranscriptHead(p),
  stateDir: path.join(os.tmpdir(), 'docketship-ask-gate'),
  readConfig: () => readAskGateConfig(),
  out: (text) => process.stdout.write(text),
  err: (text) => process.stderr.write(text),
}

interface AskGateInput {
  transcript_path?: string
  session_id?: string
  tool_input?: { questions?: AskQuestion[] }
}

/** The `hook ask-gate` command. Always exits 0: a hook error must not block the question. */
export function askGateMain(_argv: string[], io: AskGateIo = processIo): number {
  try {
    const input = JSON.parse(io.readStdin()) as AskGateInput
    const questions = input.tool_input?.questions
    if (!Array.isArray(questions) || questions.length === 0) return 0
    let entries: TranscriptEntry[] = []
    if (input.transcript_path) {
      entries = parseTranscriptEntries(io.readTail(input.transcript_path))
    }
    const head = input.transcript_path ? parseTranscriptEntries(io.readHead(input.transcript_path)) : []
    let policy = policyMergeTrue(entries)
    if (!policy) policy = policyMergeTrue(head)
    // The tail is newer than the head, so a long transcript's tail wins and a short one (head and tail overlap) reads the same either way.
    const mergeVerdict = newestMergeVerdict(entries) ?? newestMergeVerdict(head)
    const hash = questionHash(questions)
    const file = stateFile(io.stateDir, input.session_id ?? '')
    const counts = readCounts(file)
    const config = io.readConfig?.() ?? {}
    const decision = evaluateAskGate({
      ...(config.owner === undefined ? {} : { ownerName: config.owner.name }),
      triggers: config.triggers ?? [],
      questions,
      visibleText: visibleTextOf(entries),
      hasPolicyMergeTrue: policy,
      mergeVerdict,
      priorDenials: counts[hash] ?? 0,
    })
    if (decision.kind === 'deny') {
      counts[hash] = (counts[hash] ?? 0) + 1
      writeJson(file, counts)
      io.out(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: decision.reason } }) + '\n')
    } else if (decision.kind === 'allow-after-denials') {
      io.out(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', additionalContext: decision.additionalContext } }) + '\n')
    }
  } catch (error) {
    io.err(`ask-gate: allowed on error: ${String(error)}\n`)
  }
  return 0
}
