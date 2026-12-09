// PreToolUse hook on Bash: deny a `gh` write that would post on the signed-in person's login.
// src/templates/_work-rules.md's GitHub access rule needs writes to carry the App installation token, so a
// comment shows `docketship[bot]` and a reader can tell automation from the person. The rule exists, and
// acme/widgets still posted 223 of 233 MoSCoW reviews on the person's login after it landed, so the
// rule becomes a check. Merges and approvals stay on the person login, as the rule says.
// Deny: prints a PreToolUse `permissionDecision: deny` naming the snippet. Allow: prints nothing. Errors allow.
// A repo with no App installation writes plainly, behind the documented `DOCKETSHIP_GH_NO_APP=1` prefix.
import fs from 'node:fs'
import { ghAppWriteEnabled } from '../util/pref-keys.js'
import { readHookPrefs } from './hook-prefs.js'

export type GhAppWriteDecision = { kind: 'allow' } | { kind: 'deny'; reason: string }

const GH = '(?:^|[\\s;&|()])gh\\s+'
/** `gh pr merge` and `gh pr review --approve|--request-changes` are the person's decisions, not automation. */
const PR_MERGE = new RegExp(`${GH}pr\\s+merge\\b`, 'i')
const PR_REVIEW = new RegExp(`${GH}pr\\s+review\\b([^\\n;&|]*)`, 'i')
const OWNER_REVIEW = /--(?:approve|request-changes)\b|\s-s\b/i
/** Every `gh pr`/`gh issue` verb that writes. `view`, `list`, `diff`, `status`, `checks`, `checks` leave the repo alone. */
const PR_OR_ISSUE_WRITE = new RegExp(`${GH}(?:pr|issue)\\s+(?:comment|create|edit|close|reopen|delete|lock|unlock|transfer|ready|develop|unlock)\\b`, 'i')
const API = new RegExp(`${GH}api\\b([^\\n]*)`, 'i')
const API_METHOD_WRITE = /(?:-X|--method)[\s=]*(?:POST|PATCH|PUT|DELETE)\b/i
const API_FIELD = /(?:^|\s)(?:-f|--field|--input|--raw-field)\b/i
/** The documented two-step: the lookup runs first, so a failed lookup stops `gh` instead of writing on the login. */
const APP_TOKEN = /\bGH_TOKEN=/
const NO_APP = /\bDOCKETSHIP_GH_NO_APP=1\b/

const SNIPPET = 'app_token=$(docketship gh-token <owner/repo>) && [ -n "$app_token" ] && GH_TOKEN="$app_token" gh ...'

/** The deny text: what to run instead, and the one case that writes plainly. */
const DENY_REASON =
  'gh-app-write: this `gh` write would post on the signed-in person login. Write with the repo\'s GitHub App token, lookup and write in one command: ' +
  SNIPPET +
  ' (GH_TOKEN="$app_token" goes on the write itself, never as a GH_TOKEN=$(...) prefix on it). ' +
  'Merges and approvals stay on the person login. If the lookup answers `No GitHub App installation covers the requested repo`, prefix the command with DOCKETSHIP_GH_NO_APP=1 and write plainly. Switch this check off in Settings when the comment should be the person\'s.'

function isWrite(command: string): boolean {
  if (PR_OR_ISSUE_WRITE.test(command)) return true
  if (PR_MERGE.test(command)) return false
  const review = PR_REVIEW.exec(command)
  if (review !== null && !OWNER_REVIEW.test(review[1] ?? '')) return true
  const api = API.exec(command)
  if (api !== null) {
    const rest = api[1] ?? ''
    if (API_METHOD_WRITE.test(rest)) return true
    if (API_FIELD.test(rest) && !/(?:-X|--method)[\s=]*GET\b/i.test(rest)) return true
  }
  return false
}

/** Allow, or deny with the exact command shape that passes: the token lookup and the write in one shell line. `enabled` is the Settings switch (`hooks:gh-app-write`); off allows every write again. */
export function evaluateGhAppWrite(command: string, options: { enabled?: boolean } = {}): GhAppWriteDecision {
  if (options.enabled === false || NO_APP.test(command) || APP_TOKEN.test(command) || !isWrite(command)) return { kind: 'allow' }
  return { kind: 'deny', reason: DENY_REASON }
}

export interface GhAppWriteIo {
  readStdin(): string
  /** The prefs the Settings switch writes (`src/hooks/hook-prefs.ts`), read only when a write is about to be denied. Absent or empty reads as on. */
  readPrefs?(): Record<string, string> | Promise<Record<string, string>>
  out(text: string): void
  err(text: string): void
}

const processIo: GhAppWriteIo = {
  readStdin: () => fs.readFileSync(0, 'utf8'),
  readPrefs: () => readHookPrefs(),
  out: (text) => process.stdout.write(text),
  err: (text) => process.stderr.write(text),
}

interface BashHookInput {
  tool_name?: string
  tool_input?: { command?: string }
}

/** The `hook gh-app-write` command. Always exits 0: a hook error must not block the shell command. */
export async function ghAppWriteMain(_argv: string[], io: GhAppWriteIo = processIo): Promise<number> {
  try {
    const input = JSON.parse(io.readStdin()) as BashHookInput
    if (input.tool_name !== undefined && input.tool_name !== 'Bash') return 0
    const command = input.tool_input?.command
    if (typeof command !== 'string' || command.trim() === '') return 0
    // The prefs read (a file, and at most one loopback call) happens only for a command that would be denied.
    if (evaluateGhAppWrite(command).kind === 'allow') return 0
    const prefs = (await io.readPrefs?.()) ?? {}
    if (!ghAppWriteEnabled(prefs)) return 0
    io.out(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: DENY_REASON } }) + '\n')
  } catch (error) {
    io.err(`gh-app-write: allowed on error: ${String(error)}\n`)
  }
  return 0
}
