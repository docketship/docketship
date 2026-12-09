import { mkdirSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import type { Config } from '../../src/config/config.js'
import { loadConfig } from '../../src/config/config.js'
import type { ActionTarget as WorkOption } from '../../packages/hub/src/rows/action-target.js'
import { subjectKey } from '../../src/templates/context-bundle.js'
import { createLedger } from '../../src/launch/ledger.js'
import { launchPhase } from '../../src/launch/phase.js'
import { openSnapshotStore } from '../../src/producer/runtime/storage.js'
import { createStarter } from '../../src/launch/runners.js'
import { createDefaultLauncher } from '../../src/launch/default-launcher.js'
import type { T3Client, T3Shell } from '../../src/t3/client.js'
import type { CreateProjectInput, LaunchThreadInput } from '../../src/t3/rpc.js'
import { ProtocolMismatchError, T3Error } from '../../src/t3/errors.js'
import type { GitRunner } from '../../src/launch/worktree.js'
import { ports } from '../../src/ports/index.js'
import { installPorts } from '../helpers/install-ports.js'
import { fakeT3 } from '../helpers/fakes/t3.js'
import { tmpDir } from '../helpers/tmp.js'
import { EXAMPLE_CONFIG_PATH, ROOT, option, sonnet, config, shell, t3Of, fakeGit, starter, LAUNCH_NOW, startWithLedger, firstLaunch, subjectInId, answerer, NO_ROUTER, CONFIG_MODEL, TRIAGE_INSTRUCTION } from '../helpers/start-fixtures.js'

describe('createStarter', () => {
  it('launches the thread with the project settings and first message in one call (PICKER-53)', async () => {
    const { t3, launched } = t3Of()
    const result = await starter(t3)(option)
    expect(launched).toHaveLength(1)
    const launch = firstLaunch(launched)
    // The thread id is assigned before the T3 call as dk.<base64url subject>.<uuid>.
    expect(launch.threadId).toMatch(/^dk\./)
    expect(subjectInId(launch.threadId)).toBe(subjectKey(option))
    expect(result).toEqual({ threadId: launch.threadId, model: CONFIG_MODEL, ...NO_ROUTER })
    expect(launch).toMatchObject({
      projectId: 'proj-1',
      title: 'Login retry',
      interactionMode: 'plan',
      branch: 'story/EP-1-login-retry',
      worktreePath: `${ROOT}/.worktrees/ep-1-login-retry`,
      text: expect.stringContaining(`EP-1 is done ${TRIAGE_INSTRUCTION}`),
    })
  })

  it('records the model it launched the thread with as the model the bridge sent (#835)', async () => {
    const { t3, launched } = t3Of()
    const { run, ledger } = startWithLedger(t3)
    await run(option)
    expect(ledger.sentModel(firstLaunch(launched).threadId)).toEqual({ instanceId: 'claudeAgent', model: 'claude-sonnet-5' })
  })

  it('records the options of the model it launched with (#835)', async () => {
    const { t3, launched } = t3Of()
    const { run, ledger } = startWithLedger(t3)
    const opus = { instanceId: 'claudeAgent', model: 'claude-opus-5-5', options: [{ id: 'effort', value: 'high' }] }
    await run(option, { modelSelection: opus })
    expect(ledger.sentModel(firstLaunch(launched).threadId)).toEqual(opus)
  })

  it('records nothing when T3 rejects the launch (#835)', async () => {
    const { t3 } = t3Of({
      launchThread: async () => {
        throw new T3Error('rejected', { outcome: 'rejected' })
      },
    })
    const { run, ledger } = startWithLedger(t3)
    await expect(run(option)).rejects.toThrow()
    expect(ledger.launches().map((l) => ledger.sentModel(l.threadId))).toEqual([undefined])
  })

  it("keeps the id it assigned before the call when T3 returns a different threadId (reqts/row-lifecycle.md 5.2)", async () => {
    const received: LaunchThreadInput[] = []
    const { t3 } = t3Of({
      launchThread: async (input) => {
        received.push(input)
        return { threadId: 'server-assigned-id' }
      },
    })
    const result = await starter(t3)(option)
    const assigned = firstLaunch(received).threadId
    expect(assigned).toMatch(/^dk\./)
    expect(result).toEqual({ threadId: assigned, model: CONFIG_MODEL, ...NO_ROUTER })
    expect(result.threadId).not.toBe('server-assigned-id')
  })

  it('reuses the same thread id, with a new command id, on a second launch attempt after T3 rejected the first', async () => {
    const received: LaunchThreadInput[] = []
    const { t3 } = t3Of({
      launchThread: async (input) => {
        received.push(input)
        if (received.length === 1) throw new T3Error('T3 RPC call failed: 500', { outcome: 'rejected' })
        return { threadId: input.threadId }
      },
    })
    const { run, ledger } = startWithLedger(t3)
    await expect(run(option)).rejects.toThrow('500')
    expect(ledger.launches()).toHaveLength(1)
    const result = await run(option)
    expect(received).toHaveLength(2)
    expect(received[1]?.threadId).toBe(received[0]?.threadId)
    expect(received[1]?.commandId).not.toBe(received[0]?.commandId)
    expect(result.threadId).toBe(firstLaunch(received).threadId)
    // The retry updates the record in place: one record, the error cleared, the attempt counted.
    const records = ledger.launches()
    expect(records).toHaveLength(1)
    expect(records[0]).toMatchObject({ threadId: firstLaunch(received).threadId, attempts: 2, errorCode: null, errorText: null })
  })

  it('surfaces existing: true, with the id it assigned, when launchThread reports it atomically reused a thread (PICKER-53)', async () => {
    const received: LaunchThreadInput[] = []
    const { t3 } = t3Of({
      launchThread: async (input) => {
        received.push(input)
        return { threadId: 'reused-thread', existing: true }
      },
    })
    const result = await starter(t3)(option)
    expect(firstLaunch(received).threadId).toMatch(/^dk\./)
    expect(result).toEqual({ threadId: firstLaunch(received).threadId, existing: true, ...NO_ROUTER })
  })

  it('returns the current thread with existing: true and launches nothing on a second Start for the same subject', async () => {
    const { t3, launched } = t3Of()
    const run = starter(t3)
    const first = await run(option)
    expect(launched).toHaveLength(1)
    await expect(run(option)).resolves.toEqual({ threadId: first.threadId, existing: true, ...NO_ROUTER })
    expect(launched).toHaveLength(1)
  })

  it('returns the existing thread id and launches nothing when a thread already owns the option worktree', async () => {
    const root = tmpDir('start-unit-')
    const worktreePath = `${root}/.worktrees/ep-1-login-retry`
    mkdirSync(worktreePath, { recursive: true })
    const { t3, launched } = t3Of({
      shell: async () => ({
        projects: [{ id: 'proj-1', workspaceRoot: root }],
        threads: [{ id: 'thread-existing', projectId: 'proj-1', worktreePath }],
      }),
    })
    const gitCalls: string[][] = []
    const git: GitRunner = {
      runSync() { throw new Error('this fake scripts run() only') },
      async run(args) {
        gitCalls.push(args)
        return { stdout: '', stderr: '' }
      },
    }
    await expect(starter(t3, git)({ ...option, project: root })).resolves.toEqual({ threadId: 'thread-existing', existing: true, ...NO_ROUTER })
    expect(launched).toEqual([])
    // BRIEF-8 (#110): the only git call stamps the docketship-thread marker.
    expect(gitCalls).toEqual([['rev-parse', '--absolute-git-dir']])
  })

  it('createAnswerer returns the existing thread id with existing: true and launches nothing when a thread already owns the option worktree', async () => {
    const root = tmpDir('start-unit-')
    const worktreePath = `${root}/.worktrees/ep-1-login-retry`
    mkdirSync(worktreePath, { recursive: true })
    const { t3, launched } = t3Of({
      shell: async () => ({
        projects: [{ id: 'proj-1', workspaceRoot: root }],
        threads: [{ id: 'thread-existing', projectId: 'proj-1', worktreePath }],
      }),
    })
    await expect(answerer(t3)({ ...option, project: root, questions: ['q1'] })).resolves.toEqual({ threadId: 'thread-existing', existing: true })
    expect(launched).toEqual([])
  })

  it('uses the overridden modelSelection and runtimeMode instead of the config default', async () => {
    const { t3, launched } = t3Of()
    const overrides = { modelSelection: { instanceId: 'openaiAgent', model: 'gpt-5' }, runtimeMode: 'approval-required' } as const
    await starter(t3)(option, overrides)
    expect(launched[0]).toMatchObject({ modelSelection: overrides.modelSelection, runtimeMode: overrides.runtimeMode })
  })

  it('keeps the project interactionMode default when only modelSelection is overridden', async () => {
    const { t3, launched } = t3Of()
    await starter(t3)(option, { modelSelection: { instanceId: 'openaiAgent', model: 'gpt-5' } })
    expect(launched[0]).toMatchObject({ modelSelection: { instanceId: 'openaiAgent', model: 'gpt-5' }, runtimeMode: 'full-access', interactionMode: 'plan' })
  })

  it('starts a thread with config.example.json in full-access, non-plan mode (PICKER-24)', async () => {
    const exampleConfig = loadConfig(EXAMPLE_CONFIG_PATH)
    const { t3, launched } = t3Of()
    let n = 0
    const starterFromExample = createStarter({
      t3,
      config: exampleConfig,
      git: fakeGit(),
      newId: () => `id-${++n}`,
      now: () => '2026-09-24T12:00:00.000Z',
    }, 'story')
    await starterFromExample(option)
    expect(launched[0]).toMatchObject({ interactionMode: 'default', runtimeMode: 'full-access' })
  })

  it('refuses to dispatch on a protocol mismatch', async () => {
    const { t3, launched } = t3Of({
      assertProtocol: async () => {
        throw new ProtocolMismatchError(2, 1)
      },
    })
    await expect(starter(t3)(option)).rejects.toBeInstanceOf(ProtocolMismatchError)
    expect(launched).toEqual([])
  })

  it('fails with a T3Error when no T3 project has the option root', async () => {
    const { t3 } = t3Of({ shell: async () => ({ projects: [], threads: [] }) })
    const error = await starter(t3)(option).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(T3Error)
    expect(String(error)).toContain(ROOT)
  })

  it('records no-project on the ledger when no T3 project has the option root, and still throws the T3Error', async () => {
    const { t3, launched } = t3Of({ shell: async () => ({ projects: [], threads: [] }) })
    const { run, ledger } = startWithLedger(t3)
    const error = await run(option).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(T3Error)
    expect(String(error)).toContain(ROOT)
    expect(launched).toEqual([])
    const [record] = ledger.launches()
    expect(ledger.launches()).toHaveLength(1)
    expect(record?.threadId).toMatch(/^dk\./)
    expect(record?.errorCode).toBe('no-project')
    expect(record?.errorText).toContain(ROOT)
  })

  it('records no-project naming the registry when the option project is a repo slug', async () => {
    const { t3, launched } = t3Of({ shell: async () => ({ projects: [], threads: [] }) })
    const { run, ledger } = startWithLedger(t3)
    const error = await run({ ...option, project: 'example-org/example-app' }).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(T3Error)
    expect(String(error)).toContain('registry')
    expect(String(error)).toContain('example-org/example-app')
    expect(launched).toEqual([])
    const [record] = ledger.launches()
    expect(record?.errorCode).toBe('no-project')
    expect(record?.errorText).toContain('registry')
  })

  describe('bridge clone with no T3 project (CONFIG-234)', () => {
    const cloneRoot = `${config.stateDir}/clones/prediction`
    const cloneOption: WorkOption = { ...option, project: cloneRoot }
    const cloneConfig: Config = { ...config, projects: {} }
    const cloneStarter = (t3: T3Client) => {
      let n = 0
      return createStarter({ t3, config: cloneConfig, git: fakeGit(), newId: () => `id-${++n}`, now: () => '2026-09-24T12:00:00.000Z', sleep: async () => undefined }, 'story')
    }

    it('creates the T3 project for the clone, then launches the thread in a worktree under it', async () => {
      const created: CreateProjectInput[] = []
      const projects: T3Shell['projects'] = []
      const { t3, launched } = t3Of({
        shell: async () => ({ projects, threads: [] }),
        createProject: async (input) => {
          created.push(input)
          projects.push({ id: input.projectId, workspaceRoot: input.workspaceRoot })
          return { id: input.projectId, workspaceRoot: input.workspaceRoot }
        },
      })
      await cloneStarter(t3)(cloneOption)
      expect(created).toHaveLength(1)
      expect(created[0]).toMatchObject({ title: 'prediction', workspaceRoot: cloneRoot })
      expect(launched).toHaveLength(1)
      expect(launched[0]?.projectId).toBe(created[0]?.projectId)
      expect(launched[0]?.worktreePath?.startsWith(`${cloneRoot}/`)).toBe(true)
    })

    it('does not create a project when T3 already has one for the clone', async () => {
      const created: CreateProjectInput[] = []
      const { t3, launched } = t3Of({
        shell: async () => ({ projects: [{ id: 'proj-clone', workspaceRoot: cloneRoot }], threads: [] }),
        createProject: async (input) => {
          created.push(input)
          return { id: input.projectId, workspaceRoot: input.workspaceRoot }
        },
      })
      await cloneStarter(t3)(cloneOption)
      expect(created).toEqual([])
      expect(launched[0]?.projectId).toBe('proj-clone')
    })

    it('does not create a project for a repo with a local checkout', async () => {
      const created: CreateProjectInput[] = []
      const { t3 } = t3Of({
        shell: async () => ({ projects: [], threads: [] }),
        createProject: async (input) => {
          created.push(input)
          return { id: input.projectId, workspaceRoot: input.workspaceRoot }
        },
      })
      const error = await starter(t3)(option).catch((e: unknown) => e)
      expect(error).toBeInstanceOf(T3Error)
      expect(String(error)).toContain(ROOT)
      expect(created).toEqual([])
    })
  })

  describe('a launchThread failure (reqts/row-lifecycle.md 5.2)', () => {
    function recordingGit() {
      const gitCalls: string[][] = []
      const git: GitRunner = {
        runSync() { throw new Error('this fake scripts run() only') },
        async run(args) {
          gitCalls.push(args)
          if (args[0] === 'worktree' && args[1] === 'list') return { stdout: '', stderr: '' }
          if (args[0] === 'show-ref') throw new Error('not found')
          if (args[0] === 'symbolic-ref') throw new Error('not found')
          if (args[0] === 'rev-parse') return { stdout: 'main\n', stderr: '' }
          return { stdout: '', stderr: '' }
        },
      }
      return { git, gitCalls }
    }

    it('records t3-rejected on the ledger, rethrows the original error, and deletes nothing, when T3 rejects the launch', async () => {
      const failure = new T3Error('T3 RPC call failed: 500', { outcome: 'rejected' })
      const { t3, deleted } = t3Of({ launchThread: async () => { throw failure } })
      const { git, gitCalls } = recordingGit()
      const { run, ledger } = startWithLedger(t3, git)
      const error = await run(option).catch((e: unknown) => e)
      expect(error).toBe(failure)
      expect(deleted).toEqual([])
      expect(gitCalls.some((c) => c[0] === 'worktree' && c[1] === 'remove')).toBe(false)
      expect(gitCalls.some((c) => c[0] === 'branch' && c[1] === '-D')).toBe(false)
      const records = ledger.launches()
      expect(records).toHaveLength(1)
      expect(records[0]?.threadId).toMatch(/^dk\./)
      expect(records[0]).toMatchObject({ subjectKey: subjectKey(option), kind: 'start', errorCode: 't3-rejected', attempts: 1 })
      expect(records[0]?.errorText).toContain('500')
      expect(launchPhase(records[0]!, new Map(), Date.parse(LAUNCH_NOW))).toEqual({ kind: 'failed', code: 't3-rejected', text: 'T3 RPC call failed: 500' })
    })

    it('records t3-unreachable on the ledger, rethrows the original error, and deletes nothing, when T3 cannot be reached', async () => {
      const failure = new T3Error('connect ECONNREFUSED 127.0.0.1:3773', { outcome: 'unreachable' })
      const { t3, deleted } = t3Of({ launchThread: async () => { throw failure } })
      const { git, gitCalls } = recordingGit()
      const { run, ledger } = startWithLedger(t3, git)
      const error = await run(option).catch((e: unknown) => e)
      expect(error).toBe(failure)
      expect(deleted).toEqual([])
      expect(gitCalls.some((c) => c[0] === 'worktree' && c[1] === 'remove')).toBe(false)
      const records = ledger.launches()
      expect(records).toHaveLength(1)
      expect(records[0]).toMatchObject({ errorCode: 't3-unreachable', errorText: 'connect ECONNREFUSED 127.0.0.1:3773' })
    })

    it('records nothing, rethrows the original error, and deletes nothing, when the outcome is unknown (an error with no outcome)', async () => {
      const failure = new T3Error('T3 RPC call timed out')
      const { t3, deleted } = t3Of({ launchThread: async () => { throw failure } })
      const { git, gitCalls } = recordingGit()
      const { run, ledger } = startWithLedger(t3, git)
      const error = await run(option).catch((e: unknown) => e)
      expect(error).toBe(failure)
      expect(deleted).toEqual([])
      expect(gitCalls.some((c) => c[0] === 'worktree' && c[1] === 'remove')).toBe(false)
      const records = ledger.launches()
      expect(records).toHaveLength(1)
      expect(records[0]).toMatchObject({ errorCode: null, errorText: null })
    })

    it('(#1004) retries on another instance that lists the same model when T3 says the chosen instance is disabled for the project', async () => {
      const attempts: LaunchThreadInput[] = []
      const failure = new T3Error(
        'T3 RPC call to http://127.0.0.1:3774 failed: OrchestrationV2ThreadLaunchError: Provider instance "claudeAgent_example-org" is disabled for project proj-1.',
        { outcome: 'rejected' },
      )
      const { t3 } = fakeT3({ projects: shell.projects,
        launchThread: async (input) => {
          attempts.push(input)
          if (attempts.length === 1) throw failure
          return { threadId: input.threadId }
        },
      })
      const exampleOrg = { modelSelection: { instanceId: 'claudeAgent_example-org', model: 'claude-sonnet-5' }, runtimeMode: 'full-access', interactionMode: 'default' } as const
      const cfg: Config = {
        ...config,
        default: exampleOrg,
        projects: {},
        providers: [
          { instanceId: 'claudeAgent_example-org', label: 'Personal', models: [{ model: 'claude-sonnet-5', label: 'Sonnet' }] },
          { instanceId: 'claudeAgent', label: 'Example-org', models: [{ model: 'claude-sonnet-5', label: 'Sonnet' }] },
        ],
      }
      const { run, ledger } = startWithLedger(t3, fakeGit(), cfg)
      const result = await run(option)
      expect(attempts).toHaveLength(2)
      expect(attempts[0]?.modelSelection).toMatchObject({ instanceId: 'claudeAgent_example-org', model: 'claude-sonnet-5' })
      expect(attempts[1]?.modelSelection).toMatchObject({ instanceId: 'claudeAgent', model: 'claude-sonnet-5' })
      expect(attempts[1]?.commandId).toBe(attempts[0]?.commandId)
      expect(result.model).toMatchObject({ instanceId: 'claudeAgent', model: 'claude-sonnet-5' })
      expect(ledger.launches()[0]).toMatchObject({ errorCode: null, errorText: null })
    })

    it('(#1004) records config-blocked when T3 disables the chosen instance for the project and no other instance is available', async () => {
      const failure = new T3Error(
        'T3 RPC call to http://127.0.0.1:3774 failed: OrchestrationV2ThreadLaunchError: Provider instance "claudeAgent_example-org" is disabled for project proj-1.',
        { outcome: 'rejected' },
      )
      const { t3 } = fakeT3({ projects: shell.projects, launchThread: async () => { throw failure } })
      const exampleOrg = { modelSelection: { instanceId: 'claudeAgent_example-org', model: 'claude-sonnet-5' }, runtimeMode: 'full-access', interactionMode: 'default' } as const
      const cfg: Config = {
        ...config,
        default: exampleOrg,
        projects: {},
        providers: [{ instanceId: 'claudeAgent_example-org', label: 'Personal', models: [{ model: 'claude-sonnet-5', label: 'Sonnet' }] }],
      }
      const { run, ledger } = startWithLedger(t3, fakeGit(), cfg)
      const error = await run(option).catch((e: unknown) => e)
      expect(error).toBe(failure)
      const records = ledger.launches()
      expect(records).toHaveLength(1)
      // #1113 classifies a disabled-instance rejection as config-blocked, so the row waits for the sweep instead of failing as a plain rejection.
      expect(records[0]).toMatchObject({ errorCode: 'config-blocked' })
      expect(records[0]?.errorText).toContain('claudeAgent_example-org')
    })

    it('(#1004) retries on the first model of another enabled instance when the chosen model and the repo default are both on the disabled instance', async () => {
      const attempts: LaunchThreadInput[] = []
      const failure = new T3Error('Provider instance "claudeAgent_example-org" is disabled for project proj-1.', { outcome: 'rejected' })
      const { t3 } = fakeT3({ projects: shell.projects,
        launchThread: async (input) => {
          attempts.push(input)
          if (attempts.length === 1) throw failure
          return { threadId: input.threadId }
        },
      })
      const cfg: Config = {
        ...config,
        default: { modelSelection: { instanceId: 'claudeAgent_example-org', model: 'claude-sonnet-5' }, runtimeMode: 'full-access', interactionMode: 'default' },
        projects: {},
        providers: [
          { instanceId: 'claudeAgent_example-org', label: 'Personal', models: [{ model: 'claude-sonnet-5', label: 'Sonnet' }] },
          { instanceId: 'opencode', label: 'OpenRouter', models: [{ model: 'xiaomi/mimo-v2.6-pro', label: 'MiMo' }] },
        ],
      }
      const { run, ledger } = startWithLedger(t3, fakeGit(), cfg)
      await run(option)
      expect(attempts.map((a) => `${a.modelSelection.instanceId}:${a.modelSelection.model}`)).toEqual(['claudeAgent_example-org:claude-sonnet-5', 'opencode:xiaomi/mimo-v2.6-pro'])
      expect(ledger.launches()[0]).toMatchObject({ errorCode: null, errorText: null })
    })

    it('never calls deleteThread, even when it would fail', async () => {
      const deleteThread = vi.fn(async () => {
        throw new T3Error('T3 RPC call failed: 500')
      })
      const { t3 } = t3Of({ launchThread: async () => { throw new T3Error('T3 RPC call failed: 500', { outcome: 'rejected' }) }, deleteThread })
      await expect(starter(t3)(option)).rejects.toThrow('500')
      expect(deleteThread).not.toHaveBeenCalled()
    })
  })

  // Issue #59: the bridge reports a start only once T3's shell lists the thread.
  it('reads the shell until it lists the launched thread, then resolves with a launch-timing line that has a listed_ms number', async () => {
    let reads = 0
    const { t3, launched } = t3Of()
    const listing = t3.shell
    t3.shell = async () => {
      const s = await listing()
      reads += 1
      // Reads 1 and 2 are the launcher admit and the project lookup; reads 3 and 4 are the first two listing reads and lag behind the launch.
      return reads <= 4 ? { ...s, threads: [] } : s
    }
    const { run, timing } = startWithLedger(t3)
    const result = await run(option)
    const launch = firstLaunch(launched)
    expect(launch.threadId).toMatch(/^dk\./)
    expect(result).toEqual({ threadId: launch.threadId, model: CONFIG_MODEL, ...NO_ROUTER })
    await vi.waitFor(() => expect(timing).toHaveLength(1))
    expect(reads).toBe(5)
    expect(timing[0]).toMatch(new RegExp(`^launch-timing thread=${launch.threadId.replaceAll('.', '\\.')} kind=start attempt=1 step4_ms=\\d+ launch_ms=\\d+ listed_ms=\\d+ `))
  })

  // docketship#636: the Start response does not wait for the listing reads; the launch-timing line follows when they finish.
  it('resolves after launchThread returns without waiting on a 2 s shell read, then prints the launch-timing line', async () => {
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => { release = resolve })
    const { t3, launched } = t3Of()
    const listing = t3.shell
    t3.shell = async () => {
      if (launched.length > 0) await gate
      return listing()
    }
    const { run, timing } = startWithLedger(t3)
    const outcome = await Promise.race([run(option), new Promise<'waited'>((resolve) => setTimeout(() => resolve('waited'), 1000))])
    expect(outcome).not.toBe('waited')
    expect(timing).toEqual([])
    release()
    await vi.waitFor(() => expect(timing).toHaveLength(1))
    expect(timing[0]).toMatch(/ listed_ms=\d+ /)
  })

  // docketship#517: a Start that takes a minute names the step that took it.
  describe('launch-timing steps (#517)', () => {
    const STEPS = ['record', 'protocol', 'shell', 'policy', 'worktree', 'marker', 'brief', 'launch', 'listed'] as const
    const stepsOf = (line: string): Record<string, number> => Object.fromEntries(STEPS.map((step) => [step, Number(new RegExp(`\\b${step}_ms=(\\d+)`).exec(line)?.[1])]))
    const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
    // #4397: the bridge's step durations come from this clock, which moves only when a test calls `advance`; a loaded machine that really delays other steps cannot change which step reads slowest.
    const withInjectedClock = async (body: (advance: (ms: number) => void) => Promise<void>): Promise<void> => {
      let injected = 1_000
      const previous = installPorts({ ...ports(), clock: { ...ports().clock, now: () => injected } })
      try {
        await body((ms) => { injected += ms })
      } finally {
        installPorts(previous)
      }
    }
    const delayProtocolForReal = (t3: T3Client): void => {
      const protocol = t3.assertProtocol
      t3.assertProtocol = async () => { await pause(120); return protocol() }
    }

    it('prints every step in ms, and slowest= names the step with the largest one', async () => {
      const { t3 } = t3Of()
      const { run, timing } = startWithLedger(t3)
      await run(option)
      await vi.waitFor(() => expect(timing).toHaveLength(1))
      const [line] = timing
      const steps = stepsOf(line ?? '')
      for (const step of STEPS) expect(Number.isInteger(steps[step]), `${step}_ms in: ${line}`).toBe(true)
      const largest = Math.max(...Object.values(steps))
      const slowest = /slowest=(\w+)$/.exec(line ?? '')?.[1] ?? ''
      expect(steps[slowest]).toBe(largest)
    })

    it('names worktree when `git worktree add` is the slow call', () => withInjectedClock(async (advance) => {
      const { t3 } = t3Of()
      delayProtocolForReal(t3)
      const slowGit: GitRunner = { ...fakeGit(), run: async (args, cwd, options) => { if (args[0] === 'worktree' && args[1] === 'add') advance(60); return fakeGit().run(args, cwd, options) } }
      const { run, timing } = startWithLedger(t3, slowGit)
      await run(option)
      await vi.waitFor(() => expect(timing).toHaveLength(1))
      expect(timing[0]).toMatch(/slowest=worktree$/)
      expect(stepsOf(timing[0] ?? '')).toMatchObject({ worktree: 60, protocol: 0 })
    }))

    // The protocol check is held until the model policy and the brief's templates have both started. A Start that reads them one after another never releases it.
    it('checks T3\'s protocol, reads the model policy and the brief templates at once, so one slow call does not wait on the others', { timeout: 2_000 }, async () => {
      const started = new Set<string>()
      let release: () => void = () => undefined
      const gate = new Promise<void>((resolve) => (release = resolve))
      const started1 = (name: string): void => {
        started.add(name)
        if (started.has('policy') && started.has('templates')) release()
      }
      const { t3, launched } = t3Of()
      // The launcher's admit and the attempt share one shell read (#627), so the attempt's own T3 call is the protocol check.
      t3.assertProtocol = async () => gate
      let n = 0
      const newId = () => `id-${++n}`
      const ledger = createLedger(openSnapshotStore(':memory:'))
      const launcher = createDefaultLauncher({ t3, now: () => LAUNCH_NOW, newId, ledger })
      const run = createStarter({
        t3, config, git: fakeGit(), newId, now: () => LAUNCH_NOW, sleep: async () => undefined, launcher, timing: () => undefined,
        modelPolicy: async () => { started1('policy'); return { modelSelection: sonnet.modelSelection, policyModel: 'sonnet' } },
        templates: async () => { started1('templates'); return [] },
      }, 'story')
      await run(option)
      expect(launched).toHaveLength(1)
    })

    it('prints the slowest git call by name and the longest event-loop stall during the attempt', async () => {
      const { t3 } = t3Of()
      const base = fakeGit()
      const git: GitRunner = {
        ...base,
        run: async (args, cwd, options) => {
          if (args[0] === 'worktree' && args[1] === 'add') await pause(60)
          // A synchronous block like the ones that delay every awaited step in the bridge.
          if (args[0] === 'rev-parse') {
            // The monitor's first tick needs a turn of the loop; then a synchronous block shows as lag.
            await pause(30)
            for (const until = Date.now() + 120; Date.now() < until; ) { /* blocks the loop */ }
          }
          return base.run(args, cwd, options)
        },
      }
      const { run, timing } = startWithLedger(t3, git)
      await run(option)
      await vi.waitFor(() => expect(timing).toHaveLength(1))
      const line = timing[0] ?? ''
      expect(Number(/ git=(?:[\w-]+:\d+,)*worktree-add:(\d+)/.exec(line)?.[1])).toBeGreaterThanOrEqual(50)
      expect(Number(/ loop_lag_ms=(\d+)/.exec(line)?.[1])).toBeGreaterThanOrEqual(50)
    })

    // #603: `git fetch origin` held 63% to 70% of worktree_ms in every post-#604 timing line (0.4 to 0.5 s); a fetch that hangs must not hold a Start for 8 s.
    it('launches the thread 3 s after the press while `git fetch origin` never answers', async () => {
      vi.useFakeTimers()
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      try {
        const { t3, launched } = t3Of()
        const base = fakeGit()
        const git: GitRunner = { ...base, run: (args, cwd, options) => (args[0] === 'fetch' ? new Promise(() => undefined) : base.run(args, cwd, options)) }
        const { run } = startWithLedger(t3, git)
        const started = run(option)
        await vi.advanceTimersByTimeAsync(3_000)
        expect(launched).toHaveLength(1)
        await started
      } finally {
        warnSpy.mockRestore()
        vi.useRealTimers()
      }
    })

    it('names launch when launchThread is the slow call, and record when the ledger step is', () => withInjectedClock(async (advance) => {
      const slowLaunch = t3Of({ launchThread: async (input) => { advance(60); return { threadId: input.threadId } } })
      delayProtocolForReal(slowLaunch.t3)
      const first = startWithLedger(slowLaunch.t3)
      await first.run(option)
      await vi.waitFor(() => expect(first.timing).toHaveLength(1))
      expect(first.timing[0]).toMatch(/slowest=launch$/)
      expect(stepsOf(first.timing[0] ?? '')).toMatchObject({ launch: 60, protocol: 0 })

      let reads = 0
      const slowShell = t3Of()
      delayProtocolForReal(slowShell.t3)
      const base = slowShell.t3.shell
      slowShell.t3.shell = async () => {
        reads += 1
        // Read 1 is the launcher's admit read, which runs before the record step ends.
        if (reads === 1) advance(60)
        return base()
      }
      const second = startWithLedger(slowShell.t3)
      await second.run(option)
      await vi.waitFor(() => expect(second.timing).toHaveLength(1))
      expect(second.timing[0]).toMatch(/slowest=record$/)
      expect(stepsOf(second.timing[0] ?? '')).toMatchObject({ record: 60, protocol: 0 })
    }))
  })

  it('resolves, deletes nothing, and logs listed_ms=never when the shell never lists the launched thread; the phase is starting, then failed not-listed after 60 s', async () => {
    const { t3, launched, deleted } = t3Of()
    t3.shell = async () => shell
    const gitCalls: string[][] = []
    const git: GitRunner = {
      runSync() { throw new Error('this fake scripts run() only') },
      async run(args) {
        gitCalls.push(args)
        if (args[0] === 'show-ref') throw new Error('not found')
        if (args[0] === 'symbolic-ref') throw new Error('not found')
        if (args[0] === 'rev-parse') return { stdout: 'main\n', stderr: '' }
        return { stdout: '', stderr: '' }
      },
    }
    const { run, ledger, timing } = startWithLedger(t3, git)
    const result = await run(option)
    const launch = firstLaunch(launched)
    expect(result).toEqual({ threadId: launch.threadId, model: CONFIG_MODEL, ...NO_ROUTER })
    await vi.waitFor(() => expect(timing).toHaveLength(1))
    expect(timing[0]).toContain(`thread=${launch.threadId}`)
    expect(timing[0]).toContain('listed_ms=never')
    expect(deleted).toEqual([])
    expect(gitCalls.some((c) => c[0] === 'worktree' && c[1] === 'remove')).toBe(false)
    const record = ledger.get(launch.threadId)
    if (record === undefined) throw new Error('no launch record')
    expect(record.errorCode).toBeNull()
    const launchedAtMs = Date.parse(LAUNCH_NOW)
    const unlisted = new Map()
    expect(launchPhase(record, unlisted, launchedAtMs)).toEqual({ kind: 'starting', listed: false })
    expect(launchPhase(record, unlisted, launchedAtMs + 59_999)).toEqual({ kind: 'starting', listed: false })
    expect(launchPhase(record, unlisted, launchedAtMs + 60_000)).toMatchObject({ kind: 'failed', code: 'not-listed' })
  })
})
