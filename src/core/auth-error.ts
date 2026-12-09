// docketship#5521: reads a failed run's error text for the message T3 serves when Claude is signed out. Pure.

const CLAUDE_AUTH = /\bclaude could not authenticate\b/i

/** True when the message is the Claude authentication error ("Claude could not authenticate. For subscription login, run `claude auth login` on this environment's machine ..."). */
export const isClaudeAuthError = (message: string): boolean => CLAUDE_AUTH.test(message)
