#!/usr/bin/env node
/**
 * scripts/t3-import-test.ts
 *
 * #2181: `node --experimental-strip-types scripts/t3-import-test.ts --t3code <checkout>` answers two questions from docs/analysis/2026-11-06-headless-threads-into-t3.md
 * ("What a live test needs") on a throwaway T3 server:
 *   1. Does `agentSessions.import` show a hand-made transcript's history, and does the next turn continue the session?
 *   2. Does `thread.create` with `importedNativeThread` for the same session id show any history?
 *
 * The server runs from `--t3code` (a checkout of the commit docs/contributing/maintainer-runbook.md pins; `.github/workflows/contract-nightly.yml` builds the same way) on a fresh `--base-dir`
 * and its own `CLAUDE_CONFIG_DIR`, both under one new temp directory. Nothing reads `~/.t3` or `~/.claude`.
 * The follow-up turn calls the model, so the run needs credentials for the throwaway config dir: `CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY` in the environment.
 * Without one, the script runs step 2's import and the Path B check, and prints `reply: (not run: no credentials)`.
 *
 * Node strips the types itself, so this file sticks to erasable TS syntax.
 */
import { spawn, execFileSync, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Schema from 'effect/Schema'
import type * as Scope from 'effect/Scope'
import { Rpc, RpcClient, RpcGroup, RpcSerialization } from 'effect/unstable/rpc'
import { Socket } from 'effect/unstable/socket'

const CODEWORD = 'PELICAN'
const FOLLOW_UP = 'What codeword did I give you earlier in this conversation? Answer with the codeword only.'

interface Options {
  t3code: string
  port: number
  model: string
  keep: boolean
  turnTimeoutMs: number
  claudeBin: string
}

function parseArgs(argv: string[]): Options {
  const value = (flag: string): string | undefined => {
    const at = argv.indexOf(flag)
    return at === -1 ? undefined : argv[at + 1]
  }
  const t3code = value('--t3code') ?? process.env.T3CODE_DIR
  if (t3code === undefined) {
    console.error('usage: t3-import-test.ts --t3code <t3code checkout> [--port 3811] [--model claude-haiku-4-5] [--claude-bin /usr/local/bin/claude] [--keep] [--turn-timeout-ms 120000]')
    process.exit(2)
  }
  return {
    t3code,
    port: Number(value('--port') ?? 3811),
    model: value('--model') ?? 'claude-haiku-4-5',
    keep: argv.includes('--keep'),
    turnTimeoutMs: Number(value('--turn-timeout-ms') ?? 120000),
    claudeBin: value('--claude-bin') ?? '/usr/local/bin/claude',
  }
}

const Loose = (tag: string) => Rpc.make(tag, { payload: Schema.Unknown, success: Schema.Unknown, error: Schema.Unknown })
const Group = RpcGroup.make(Loose('agentSessions.import'), Loose('agentSessions.scan'), Loose('orchestration.dispatchCommand'), Loose('orchestration.getThreadProjection'))

interface Connection {
  call(tag: string, payload: unknown): Promise<unknown>
}

function connect(baseUrl: string, token: string): Connection {
  async function call(tag: string, payload: unknown): Promise<unknown> {
    const res = await fetch(new URL('/api/auth/websocket-ticket', baseUrl), { method: 'POST', headers: { authorization: `Bearer ${token}` } })
    if (!res.ok) throw new Error(`ws ticket: ${res.status} ${(await res.text()).slice(0, 200)}`)
    const { ticket } = (await res.json()) as { ticket: string }
    const origin = new URL(baseUrl)
    origin.protocol = 'ws:'
    origin.pathname = '/ws'
    origin.search = `?orchestrationProtocol=2&wsTicket=${encodeURIComponent(ticket)}`
    const socket = Socket.layerWebSocket(origin.toString()).pipe(Layer.provide(Socket.layerWebSocketConstructorGlobal))
    const protocol = RpcClient.layerProtocolSocket().pipe(Layer.provide(socket), Layer.provide(RpcSerialization.layerJson))
    const program: Effect.Effect<unknown, unknown, RpcClient.Protocol | Scope.Scope> = Effect.gen(function* () {
      const client = yield* RpcClient.make(Group)
      const method = client[tag as keyof typeof client] as (input: unknown) => Effect.Effect<unknown, unknown>
      return yield* method(payload)
    })
    return Effect.runPromise(program.pipe(Effect.scoped, Effect.provide(protocol)))
  }
  return { call }
}

function describe(cause: unknown): string {
  if (cause !== null && typeof cause === 'object') return JSON.stringify(cause, Object.getOwnPropertyNames(cause)).slice(0, 600)
  return String(cause)
}

/** The transcript Claude Code writes: one JSON line per record, `cwd` and `sessionId` on each, text content on `user` and `assistant`. */
function transcript(sessionId: string, cwd: string): string {
  const base = Date.parse('2026-11-06T10:00:00.000Z')
  const turns: Array<{ role: 'user' | 'assistant'; text: string }> = [
    { role: 'user', text: `Remember this codeword for later: ${CODEWORD}. Reply with the word ok.` },
    { role: 'assistant', text: 'ok' },
    { role: 'user', text: 'Thanks. Say hello.' },
    { role: 'assistant', text: 'Hello.' },
  ]
  let parentUuid: string | null = null
  return (
    turns
      .map((turn, index) => {
        const uuid = randomUUID()
        const record: Record<string, unknown> = {
          parentUuid,
          isSidechain: false,
          userType: 'external',
          cwd,
          sessionId,
          version: '2.1.0',
          gitBranch: 'main',
          type: turn.role,
          uuid,
          timestamp: new Date(base + index * 5000).toISOString(),
          message:
            turn.role === 'user'
              ? { role: 'user', content: turn.text }
              : { id: `msg_${index}`, type: 'message', role: 'assistant', model: 'claude-haiku-4-5', content: [{ type: 'text', text: turn.text }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } },
        }
        parentUuid = uuid
        return JSON.stringify(record)
      })
      .join('\n') + '\n'
  )
}

function encodeCwd(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, '-')
}

interface Projection {
  thread: Record<string, unknown>
  messages: Array<{ role: string; text: string; streaming: boolean }>
  runs: Array<{ status?: string }>
  providerThreads: Array<{ nativeThreadRef?: { nativeId?: string }; status?: string }>
}

async function projection(conn: Connection, threadId: string): Promise<Projection | null> {
  try {
    return (await conn.call('orchestration.getThreadProjection', { threadId })) as Projection
  } catch (cause) {
    console.log(`projection(${threadId}) failed: ${describe(cause)}`)
    return null
  }
}

/** The `query.open` record in T3's provider log names the SDK option that carries the session id: `resume` continues a session, `sessionId` claims a new one and fails for an id that already has a transcript. */
function sessionOption(baseDir: string, sessionId: string): string {
  const dir = join(baseDir, 'userdata', 'logs', 'provider')
  const opened: string[] = []
  let files: string[] = []
  try {
    files = readdirSync(dir)
  } catch {
    return 'no provider log'
  }
  for (const file of files) {
    for (const line of readFileSync(join(dir, file), 'utf8').split('\n')) {
      if (!line.includes('"query.open"') || !line.includes(sessionId)) continue
      const options = line.slice(line.indexOf('"payload"')).match(/"(resume|sessionId)":"([^"]+)"/g) ?? []
      opened.push(options.map((option) => option.split(':')[0]!.replaceAll('"', '')).join('+'))
    }
  }
  return opened.length === 0 ? 'no query.open for the session' : opened.join(', ')
}

/** The first Claude Code failure line the server logged, or `none`. */
function serverFailure(log: string): string {
  const text = readFileSync(log, 'utf8')
  const match = text.match(/\[cause\]: (Error: [^\n]+)/)
  return match?.[1]?.replace(/\\n.*$/, '') ?? 'none'
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor<T>(what: string, ms: number, probe: () => Promise<T | null>): Promise<T | null> {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    const found = await probe()
    if (found !== null) return found
    await sleep(1500)
  }
  console.log(`timed out waiting for ${what}`)
  return null
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2))
  const root = realpathSync(mkdtempSync(join(tmpdir(), 't3-import-test-')))
  const baseDir = join(root, 'base')
  const claudeDir = join(root, 'claude')
  const homeDir = join(root, 'home')
  const workDir = join(root, 'project')
  for (const dir of [baseDir, claudeDir, homeDir, workDir]) mkdirSync(dir)
  console.log(`state: ${root}`)

  const sessionId = randomUUID()
  const projectsDir = join(claudeDir, 'projects', encodeCwd(workDir))
  mkdirSync(projectsDir, { recursive: true })
  writeFileSync(join(projectsDir, `${sessionId}.jsonl`), transcript(sessionId, workDir))

  // The server finds `claude` on its PATH. A shell wrapper that maps accounts to directories refuses the sample directory, so the PATH holds the real binary's directory only.
  const env: NodeJS.ProcessEnv = { PATH: [dirname(opts.claudeBin), dirname(process.execPath), '/usr/bin', '/bin'].join(':'), HOME: homeDir, CLAUDE_CONFIG_DIR: claudeDir }
  const credentialKey = process.env.CLAUDE_CODE_OAUTH_TOKEN !== undefined ? 'CLAUDE_CODE_OAUTH_TOKEN' : process.env.ANTHROPIC_API_KEY !== undefined ? 'ANTHROPIC_API_KEY' : undefined
  if (credentialKey !== undefined) env[credentialKey] = process.env[credentialKey]
  const serverDir = join(opts.t3code, 'apps', 'server')
  const log = join(root, 'server.log')
  const out = openSync(log, 'w')
  const server: ChildProcess = spawn(process.execPath, ['src/bin.ts', 'serve', '--port', String(opts.port), '--base-dir', baseDir, '--no-browser'], { cwd: serverDir, env, stdio: ['ignore', out, out] })
  console.log(`server pid ${server.pid} on port ${opts.port}, base-dir ${baseDir}`)
  const baseUrl = `http://127.0.0.1:${opts.port}`
  try {
    const up = await waitFor('the server', 90000, async () => {
      try {
        return (await fetch(`${baseUrl}/.well-known/t3/environment`)).ok ? true : null
      } catch {
        return null
      }
    })
    if (up === null) throw new Error(`server did not start; see ${log}`)
    const token = execFileSync(process.execPath, ['src/bin.ts', 'auth', 'session', 'issue', '--base-dir', baseDir, '--token-only'], { cwd: serverDir, env, encoding: 'utf8' }).split('\n')[0]!.trim()
    const bearer = { authorization: `Bearer ${token}`, 'content-type': 'application/json' }
    const conn = connect(baseUrl, token)

    const projectId = randomUUID()
    const created = await fetch(`${baseUrl}/api/projects/mutate`, {
      method: 'POST',
      headers: bearer,
      body: JSON.stringify({ type: 'project.create', commandId: randomUUID(), projectId, title: 'sample', workspaceRoot: workDir, createdAt: new Date().toISOString() }),
    })
    console.log(`project.create: ${created.status} ${(await created.text()).slice(0, 160)}`)

    // Path A: agentSessions.import
    const importResult = await conn.call('agentSessions.import', { projectId, expectedWorkspaceRoot: workDir }).catch((cause) => ({ error: describe(cause) }))
    console.log(`agentSessions.import: ${JSON.stringify(importResult)}`)
    const threadId = `import:claudeAgent:${sessionId}`
    const imported = await projection(conn, threadId)
    const importedMessages = imported?.messages ?? []
    console.log(`imported thread ${threadId}: ${importedMessages.length} messages`)
    for (const message of importedMessages) console.log(`  ${message.role}: ${message.text.slice(0, 80)}`)
    console.log(`imported thread providerThreads: ${JSON.stringify(imported?.providerThreads.map((p) => ({ nativeId: p.nativeThreadRef?.nativeId, status: p.status })))}`)

    let reply = '(not run: no credentials)'
    if (credentialKey !== undefined && imported !== null) {
      const before = importedMessages.length
      const dispatched = await conn
        .call('orchestration.dispatchCommand', {
          type: 'message.dispatch',
          createdBy: 'user',
          creationSource: 'server',
          commandId: randomUUID(),
          threadId,
          messageId: randomUUID(),
          text: FOLLOW_UP,
          attachments: [],
          dispatchMode: { type: 'queue_after_active' },
          modelSelection: { instanceId: 'claudeAgent', model: opts.model },
        })
        .catch((cause) => ({ error: describe(cause) }))
      console.log(`message.dispatch: ${JSON.stringify(dispatched)}`)
      const settled = await waitFor('the reply', opts.turnTimeoutMs, async () => {
        const next = await projection(conn, threadId)
        if (next === null) return null
        const last = next.messages.at(-1)
        return next.messages.length > before + 1 && last?.role === 'assistant' && !last.streaming ? next : null
      })
      reply = settled?.messages.at(-1)?.text ?? '(no reply)'
      console.log(`messages after the turn: ${settled?.messages.length ?? 'n/a'}`)
    }
    console.log(`reply: ${reply}`)
    console.log(`reply continues the session: ${reply.includes(CODEWORD)}`)
    console.log(`T3 opened the session with: ${sessionOption(baseDir, sessionId)}`)
    console.log(`server log failure: ${serverFailure(log)}`)

    // Path B: thread.create with importedNativeThread, for a second session id on the same project.
    const pathBSession = randomUUID()
    writeFileSync(join(projectsDir, `${pathBSession}.jsonl`), transcript(pathBSession, workDir))
    const pathBThread = randomUUID()
    const dispatchedB = await conn
      .call('orchestration.dispatchCommand', {
        type: 'thread.create',
        createdBy: 'user',
        creationSource: 'server',
        commandId: randomUUID(),
        threadId: pathBThread,
        projectId,
        title: 'path B',
        modelSelection: { instanceId: 'claudeAgent', model: opts.model },
        runtimeMode: 'full-access',
        interactionMode: 'default',
        branch: null,
        worktreePath: null,
        importedNativeThread: { ref: { driver: 'claudeAgent', nativeId: pathBSession, strength: 'strong' } },
      })
      .catch((cause) => ({ error: describe(cause) }))
    console.log(`thread.create (importedNativeThread): ${JSON.stringify(dispatchedB)}`)
    const pathB = await projection(conn, pathBThread)
    console.log(`path B thread ${pathBThread}: ${pathB?.messages.length ?? 'no projection'} messages; providerThreads ${JSON.stringify(pathB?.providerThreads.map((p) => ({ nativeId: p.nativeThreadRef?.nativeId, status: p.status })))}`)

    console.log('--- result')
    console.log(`import message count: ${importedMessages.length}`)
    console.log(`follow-up reply: ${reply}`)
    console.log(`thread.create importedNativeThread message count: ${pathB?.messages.length ?? 'n/a'}`)
  } finally {
    if (server.pid !== undefined) server.kill('SIGTERM')
    await sleep(500)
    if (opts.keep) console.log(`kept ${root}`)
    else rmSync(root, { recursive: true, force: true })
  }
}

main().catch((cause) => {
  console.error(cause)
  process.exit(1)
})
