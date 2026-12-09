// The real `ClaudeProcessRunner` (src/harness/claude-code/index.ts): one `claude` process per turn, spawned with `node:child_process`. The harness holds the session logic; this file only starts and stops processes.
import { spawn } from 'node:child_process'
import type { ClaudeProcessRunner } from '../harness/claude-code/index.js'

/** The part of a process's stderr kept for a failure message. */
const STDERR_TAIL_CHARS = 4000

export interface ClaudeProcessRunnerOptions {
  /** The program to run. Default `claude`, found on the PATH. */
  command?: string
  /** The child's environment. Default: this process's own. */
  env?: Readonly<Record<string, string | undefined>>
}

export function createClaudeProcessRunner(options: ClaudeProcessRunnerOptions = {}): ClaudeProcessRunner {
  const command = options.command ?? 'claude'
  return {
    spawn(args, opts) {
      // stdout carries the stream-json events; the session's own transcript on disk is the record, so nothing reads them and the pipe is not opened.
      const child = spawn(command, [...args], {
        stdio: ['ignore', 'ignore', 'pipe'],
        ...(opts.cwd === undefined ? {} : { cwd: opts.cwd }),
        ...(options.env === undefined ? {} : { env: { ...options.env } }),
      })
      let stderr = ''
      child.stderr.setEncoding('utf8')
      child.stderr.on('data', (chunk: string) => {
        stderr = (stderr + chunk).slice(-STDERR_TAIL_CHARS)
      })
      const done = new Promise<{ exitCode: number | null; signal: string | null; stderr: string }>((resolve, reject) => {
        child.once('error', reject)
        child.once('close', (exitCode, signal) => resolve({ exitCode, signal, stderr }))
      })
      return { done, abort: () => void child.kill('SIGINT') }
    },
  }
}
