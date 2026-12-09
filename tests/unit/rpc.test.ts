import http from 'node:http'
import type net from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { T3Error } from '../../src/t3/errors.js'
import { archiveThreadRequest, unarchiveThreadRequest, deleteThreadRequest, describeCause, dismissUserInputRequest, interruptRunRequest, respondRuntimeRequestRequest, isDefiniteRejection, launchThread, launchThreadRequest, type LaunchThreadInput, settleThreadRequest, unsettleThreadRequest, dispatchMessageRequest, unwatchPullRequestRequest, cancelQueuedRunRequest } from '../../src/t3/rpc.js'

describe('launchThreadRequest (PICKER-53: protocol-2 orchestration.launchThread)', () => {
  it('builds the exact orchestration.launchThread payload T3 protocol 2 expects', () => {
    expect(
      launchThreadRequest({
        commandId: 'cmd-1',
        threadId: 'thread-1',
        projectId: 'proj-1',
        title: 'Login retry',
        modelSelection: { instanceId: 'claudeAgent', model: 'claude-sonnet-5' },
        runtimeMode: 'full-access',
        interactionMode: 'default',
        worktreePath: '/Users/owner/Sites/example-org/example-app/.worktrees/ep-1-login-retry',
        branch: 'story/EP-1-login-retry',
        messageId: 'msg-1',
        text: '/goal EP-1 is done',
      }),
    ).toEqual({
      commandId: 'cmd-1',
      creationSource: 'server',
      threadId: 'thread-1',
      projectId: 'proj-1',
      title: 'Login retry',
      modelSelection: { instanceId: 'claudeAgent', model: 'claude-sonnet-5' },
      runtimeMode: 'full-access',
      interactionMode: 'default',
      workspaceStrategy: {
        type: 'existing_worktree',
        worktreePath: '/Users/owner/Sites/example-org/example-app/.worktrees/ep-1-login-retry',
        branch: 'story/EP-1-login-retry',
      },
      initialMessage: { messageId: 'msg-1', text: '/goal EP-1 is done', attachments: [] },
    })
  })
})

describe('launchThreadRequest for a thread with no worktree (#416)', () => {
  it('asks for the project root and sends no worktreePath or branch', () => {
    const request = launchThreadRequest({
      commandId: 'cmd-1',
      threadId: 'thread-1',
      projectId: 'no-project-id',
      title: 'Picker theme setup',
      modelSelection: { instanceId: 'claudeAgent', model: 'claude-sonnet-5' },
      runtimeMode: 'full-access',
      interactionMode: 'default',
      messageId: 'msg-1',
      text: 'report the theme',
    })
    expect(request.projectId).toBe('no-project-id')
    expect(request.workspaceStrategy).toEqual({ type: 'root' })
  })
})

describe('launchThreadRequest for a thread whose worktree T3 creates (ENV-3, #743)', () => {
  it('sends a worktree strategy with baseRef, branch and startFromOrigin, and no worktreePath', () => {
    const request = launchThreadRequest({
      commandId: 'cmd-1',
      threadId: 'thread-1',
      projectId: 'proj-1',
      title: 'Login retry',
      modelSelection: { instanceId: 'claudeAgent', model: 'claude-sonnet-5' },
      runtimeMode: 'full-access',
      interactionMode: 'default',
      newWorktree: { baseRef: 'develop', branch: 'story/EP-1-login-retry', startFromOrigin: true },
      messageId: 'msg-1',
      text: 'go',
    })
    expect(request.workspaceStrategy).toEqual({ type: 'worktree', baseRef: 'develop', branch: 'story/EP-1-login-retry', startFromOrigin: true })
  })
})

describe('deleteThreadRequest', () => {
  it('builds the orchestration.dispatchCommand thread.delete payload', () => {
    expect(deleteThreadRequest({ commandId: 'cmd-2', threadId: 'thread-1' })).toEqual({
      type: 'thread.delete',
      commandId: 'cmd-2',
      threadId: 'thread-1',
    })
  })
})

describe('unsettleThreadRequest (#3231)', () => {
  it('is the thread.unsettle wire payload, with the user reason T3 requires', () => {
    expect(unsettleThreadRequest({ commandId: 'cmd-9', threadId: 'thread-1' })).toEqual({ type: 'thread.unsettle', commandId: 'cmd-9', threadId: 'thread-1', reason: 'user' })
  })
})

describe('settleThreadRequest (PICKER-15)', () => {
  it('builds the orchestration.dispatchCommand thread.settle payload', () => {
    expect(settleThreadRequest({ commandId: 'cmd-3', threadId: 'thread-1' })).toEqual({
      type: 'thread.settle',
      commandId: 'cmd-3',
      threadId: 'thread-1',
    })
  })
})

describe('unwatchPullRequestRequest (#533)', () => {
  it('builds the thread.pull-request.watch payload with watching false and no link', () => {
    expect(unwatchPullRequestRequest({ commandId: 'cmd-5', threadId: 'thread-1', repository: 'acme/widgets', number: 7 })).toEqual({
      type: 'thread.pull-request.watch',
      commandId: 'cmd-5',
      threadId: 'thread-1',
      host: 'github.com',
      repository: 'acme/widgets',
      number: 7,
      watching: false,
    })
  })
})

describe('dispatchMessageRequest (PICKER-11)', () => {
  it('builds the orchestration.dispatchCommand message.dispatch payload', () => {
    expect(dispatchMessageRequest({ commandId: 'cmd-4', threadId: 'thread-1', messageId: 'msg-2', text: '/goal x' })).toEqual({
      type: 'message.dispatch',
      createdBy: 'user',
      creationSource: 'server',
      commandId: 'cmd-4',
      threadId: 'thread-1',
      messageId: 'msg-2',
      text: '/goal x',
      attachments: [],
      dispatchMode: { type: 'queue_after_active' },
    })
  })

  it('carries the optional modelSelection (#813) and omits the key when none is given', () => {
    const selection = { instanceId: 'openrouter', model: 'xiaomi/mimo-v2.6-pro', options: [{ id: 'reasoning', value: 'high' }] }
    const withModel = dispatchMessageRequest({ commandId: 'cmd-5', threadId: 'thread-1', messageId: 'msg-3', text: 'hi', modelSelection: selection })
    expect(withModel.modelSelection).toEqual(selection)
    const without = dispatchMessageRequest({ commandId: 'cmd-5', threadId: 'thread-1', messageId: 'msg-3', text: 'hi' })
    expect('modelSelection' in without).toBe(false)
  })
})

describe('describeCause (PICKER-53: Effect.runPromise rejects with the raw failure value, not an Error)', () => {
  it('names the _tag and message of a decoded RpcFailure instead of collapsing to [object Object]', () => {
    expect(describeCause({ _tag: 'EnvironmentAuthInvalidError', message: 'invalid credential' })).toBe(
      'EnvironmentAuthInvalidError: invalid credential',
    )
  })

  it('names just the _tag when the failure carries no message', () => {
    expect(describeCause({ _tag: 'EnvironmentAuthInvalidError' })).toBe('EnvironmentAuthInvalidError')
  })

  it('falls back to String() for a plain Error', () => {
    expect(describeCause(new Error('boom'))).toBe('Error: boom')
  })
})

describe('isDefiniteRejection (#311: a retry needs a new command id only after T3 answered with a failure)', () => {
  it('reads T3\'s own launch failure as a definite rejection', () => {
    // `OrchestrationV2ThreadLaunchError` is the tag packages/contracts/src/orchestrationV2.ts declares at v0.0.46-nightly.20261008.2833.
    expect(isDefiniteRejection({ _tag: 'OrchestrationV2ThreadLaunchError', message: 'no such project' })).toBe(true)
    expect(isDefiniteRejection({ _tag: 'OrchestrationV2DispatchCommandError' })).toBe(true)
  })

  it.each(['SocketError', 'RpcClientError', 'TimeoutException', 'SocketCloseError'])('reads %s as an unknown outcome', (tag) => {
    expect(isDefiniteRejection({ _tag: tag })).toBe(false)
  })

  it('reads a failure with no tag as an unknown outcome', () => {
    expect(isDefiniteRejection(new Error('boom'))).toBe(false)
    expect(isDefiniteRejection(null)).toBe(false)
  })
})

describe('respondRuntimeRequestRequest (docketship#2685: answering an open question)', () => {
  it('builds the orchestration.dispatchCommand runtime-request.respond payload with answers keyed by question id', () => {
    expect(respondRuntimeRequestRequest({ commandId: 'cmd-6', threadId: 'thread-1', requestId: 'rq-1', answers: { 'q-a': 'Use jitter.' } })).toEqual({
      type: 'runtime-request.respond',
      commandId: 'cmd-6',
      threadId: 'thread-1',
      requestId: 'rq-1',
      answers: { 'q-a': 'Use jitter.' },
    })
  })
})

describe('interruptRunRequest (#313: the Stop button)', () => {
  it('builds the orchestration.dispatchCommand run.interrupt payload with holdQueue', () => {
    expect(interruptRunRequest({ commandId: 'cmd-5', threadId: 'thread-1', runId: 'T3-run-2' })).toEqual({
      type: 'run.interrupt',
      commandId: 'cmd-5',
      threadId: 'thread-1',
      runId: 'T3-run-2',
      holdQueue: true,
    })
  })
})

describe('dismissUserInputRequest (docketship#2685: a thread whose story closed)', () => {
  it('builds the orchestration.dispatchCommand thread.user-input.dismiss payload, with no answer field', () => {
    expect(dismissUserInputRequest({ commandId: 'cmd-6', threadId: 'thread-1', requestId: 'req-1' })).toEqual({
      type: 'thread.user-input.dismiss',
      commandId: 'cmd-6',
      threadId: 'thread-1',
      requestId: 'req-1',
    })
  })
})

// docketship#1939: Fix launches on Example-Org/example-app#1695 and #1736 failed with `RpcClientError: SocketOpenError: timeout waiting for "open"`. The socket never opened,
// so no command left this machine, yet the launch kept no error code and its row read `failed: not-listed` with no end.
describe('launchThread when the /ws socket never opens (docketship#1939)', () => {
  const servers: http.Server[] = []
  afterEach(async () => {
    await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))))
  })

  it('fails with outcome unreachable, since T3 cannot have received the command', async () => {
    const server = http.createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/api/auth/websocket-ticket') return void res.setHeader('content-type', 'application/json').end(JSON.stringify({ ticket: 't' }))
      res.statusCode = 404
      res.end()
    })
    // The upgrade is dropped before the handshake answers, so the WebSocket errors before `open`.
    server.on('upgrade', (_req, socket: net.Socket) => socket.destroy())
    servers.push(server)
    const port = await new Promise<number>((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as net.AddressInfo).port)))
    const input = { commandId: 'c1', threadId: 'dk.x.1', projectId: 'p', title: 't', modelSelection: { instanceId: 'claudeAgent', model: 'claude-sonnet-5' }, runtimeMode: 'full-access', interactionMode: 'default', messageId: 'm1', text: 'hi' } as unknown as LaunchThreadInput
    const failure = await launchThread(`http://127.0.0.1:${port}`, 'token', input, 5_000).then(
      () => null,
      (error: unknown) => error,
    )
    expect(failure).toBeInstanceOf(T3Error)
    expect((failure as T3Error).message).toMatch(/SocketOpenError/)
    expect((failure as T3Error).outcome).toBe('unreachable')
  })
})

describe('archiveThreadRequest (docketship#2148)', () => {
  it('builds the thread.archive command T3 takes from a client', () => {
    expect(archiveThreadRequest({ commandId: 'cmd-9', threadId: 'thread-1' })).toEqual({ type: 'thread.archive', commandId: 'cmd-9', threadId: 'thread-1' })
  })

  it('builds the thread.unarchive command', () => {
    expect(unarchiveThreadRequest({ commandId: 'cmd-10', threadId: 'thread-1' })).toEqual({ type: 'thread.unarchive', commandId: 'cmd-10', threadId: 'thread-1' })
  })
})

describe('cancelQueuedRunRequest (a settle blocked by a queued message)', () => {
  it('builds the orchestration.dispatchCommand queued-run.cancel payload', () => {
    expect(cancelQueuedRunRequest({ commandId: 'cmd-7', threadId: 'thread-1', runId: 'run-q' })).toEqual({
      type: 'queued-run.cancel',
      commandId: 'cmd-7',
      threadId: 'thread-1',
      runId: 'run-q',
    })
  })
})
