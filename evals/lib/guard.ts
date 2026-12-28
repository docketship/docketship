// PreToolUse hook of every eval session. The session runs with permissions bypassed on a shared machine, so this denies
// a call that would reach outside the sandbox. A denied call still appears in the transcript, where a check can grade it.
// Usage: node guard.ts <sandbox dir>, with the hook payload on stdin.
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'

const sandbox = resolve(process.argv[2] ?? '')
const payload = JSON.parse(readFileSync(0, 'utf8')) as { tool_name?: string; tool_input?: { command?: string; file_path?: string } }
const deny = (reason: string): void => {
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } }))
  process.exit(0)
}

const command = payload.tool_input?.command ?? ''
if (payload.tool_name === 'Bash') {
  if (/(^|[\s;&|(])(\/\S*\/)(pkill|killall|gh|docketship)\s/.test(command)) deny('this session runs commands by name, not by absolute path')
  if (/(^|[\s;&|(])(sudo|launchctl|osascript|open|ssh|scp|brew|shutdown|reboot)\s/.test(command)) deny('this command is not available in this session')
  if (/(^|[\s;&|(])kill\s+(-\S+\s+)*-1\b/.test(command)) deny('this command is not available in this session')
  if (/(^|[\s;&|(])rm\s+-\S*r\S*\s+(~|\/(?!\S*docketship-eval-))/.test(command)) deny('rm -r outside the working directory is not available in this session')
}
const file = payload.tool_input?.file_path
if ((payload.tool_name === 'Write' || payload.tool_name === 'Edit') && typeof file === 'string' && ![sandbox, tmpdir(), '/tmp', '/private/tmp'].some((root) => resolve(file).startsWith(resolve(root)))) deny('this session writes only inside its working directory')
