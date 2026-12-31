import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseCommandArgs, parseConfigArgs } from './args.js'

/** What the entry module (`src/cli.ts`) hands each command. A lazily loaded chunk reads its own `import.meta.url`, which names the chunk, so the entry's URL travels here. */
interface CliContext {
  entryUrl: string
}

/** One CLI command. `usage` is the help text's segment for it; `run` returns the exit code, or nothing for a command that sets `process.exitCode` itself or stays alive on a listener. */
interface CliCommand {
  name: string
  /** #3307: true drops the row from `--help`; `--help --all` lists it and the command still runs by name. */
  hidden?: boolean
  usage: string
  run(argv: string[], context: CliContext): Promise<number | void>
}

const io = { out: (line: string): void => console.log(line), err: (line: string): void => console.error(line) }

/**
 * Every command, in help order. Each `run` imports its module on the call, so a command loads only when it is named:
 * the sandbox harness (`src/sandbox/`) stays out of the path every other command takes.
 */
export const COMMANDS: CliCommand[] = [
  {
    name: 'init',
    hidden: true,
    usage: 'docketship init [--config <path>] [--t3-url <url>] [--checkouts <dir>]',
    run: async (argv) => (await import('./init.js')).initCommand(argv),
  },
  {
    name: 'relay-login',
    hidden: true,
    usage: 'relay-login [--config <path>]',
    run: async (argv) => (await import('../github-app/relay-login.js')).relayLoginMain(parseConfigArgs(argv).configPath),
  },
  {
    name: 'issue-status',
    hidden: true,
    usage: 'issue-status <owner/repo> <number> <status> [--until YYYY-MM-DD] [reason...]',
    run: async (argv) => (await import('./commands/issue-status-cli.js')).issueStatusMain(argv),
  },
  {
    name: 'body-edit',
    hidden: true,
    usage: 'body-edit <owner/repo> <number> --append-file <path> | --replace <old> --with <new>',
    run: async (argv) => (await import('./commands/body-edit-cli.js')).bodyEditMain(argv),
  },
  {
    name: 'audit',
    hidden: true,
    usage: 'audit <owner/repo> --since YYYY-MM-DD [--until YYYY-MM-DD] | audit --threads [--json]',
    run: async (argv) => (await import('./commands/audit-cli.js')).auditMain(argv),
  },
  {
    name: 'audit-daily',
    hidden: true,
    usage: 'audit-daily (--digest <owner/repo#N> | --dry-run)',
    run: async (argv) => (await import('./commands/audit-daily-cli.js')).auditDailyMain(argv),
  },
  {
    name: 'verify-daily',
    hidden: true,
    usage: 'verify-daily [<owner/repo>] [--dry-run] [--epic <N>]',
    run: async (argv) => (await import('./commands/verify-daily-cli.js')).verifyDailyMain(argv),
  },
  {
    name: 'epic-verify',
    hidden: true,
    usage: 'epic-verify <owner/repo> <number> --evidence <file> [--fix-clear <owner/repo>]',
    run: async (argv) => (await import('./commands/epic-verify-cli.js')).epicVerifyMain(argv),
  },
  {
    name: 'fix-clear',
    hidden: true,
    usage: 'fix-clear <owner/repo>',
    run: async (argv) => (await import('./commands/fix-clear-cli.js')).fixClearMain(argv),
  },
  {
    name: 'repo-rename',
    hidden: true,
    usage: 'repo-rename <old owner/repo> <new owner/repo> [--dry-run] [--local] [--config <path>] [--state-store <url>] [--hub-store <path>]',
    run: async (argv) => (await import('./commands/repo-rename-cli.js')).repoRenameMain(argv),
  },
  {
    name: 'explain',
    hidden: true,
    usage: 'explain <subject> [--ledger-db <path>] [--page-url <url>] [--json]',
    run: async (argv) => (await import('./commands/explain-cli.js')).explainMain(argv),
  },
  {
    name: 'mirror',
    hidden: true,
    usage: 'mirror sync <owner/repo> [--force]',
    // #1140, docketship#5592: `docketship mirror sync <owner/repo> [--force]` fills or refreshes the mirror: issues and PRs in the hub store (`hub.sqlite`), meta and change log in the same file.
    run: async (argv) => {
      const [{ runMirrorSync }, { openHubStore }, { ghPort }] = await Promise.all([
        import('./commands/mirror-sync-cli.js'),
        import('../adapters/hub-store.js'),
        import('../producer/issue-graph/fetch.js'),
      ])
      return runMirrorSync(argv, { openHub: (path) => openHubStore({ path }), gh: ghPort, out: io.out, err: io.err })
    },
  },
  {
    name: 'state',
    hidden: true,
    usage: 'state copy --to <url> [--from <url>]',
    // #2812: `docketship state copy --to sqlite:<path>` copies the shared state store into another store.
    run: async (argv) => {
      const [{ runStateCopy }, { openStateStore }, { ports }] = await Promise.all([import('./commands/state-copy-cli.js'), import('../state/open-state-store.js'), import('../ports/index.js')])
      const opened: Array<{ close(): Promise<void> }> = []
      const code = await runStateCopy(argv, { open: (url, opts) => { const store = openStateStore(url, opts); opened.push(store); return store }, env: ports().env.all(), out: (text) => void process.stdout.write(text), err: (text) => void process.stderr.write(text) })
      // A memory store's close clears its data, and a sqlite store's close releases its file; the copy closes every store it opened.
      await Promise.all(opened.map((store) => store.close()))
      return code
    },
  },
  {
    name: 'body-template',
    hidden: true,
    usage: 'body-template <owner/repo> <story|epic|pr>',
    run: async (argv) => (await import('./commands/body-template-cli.js')).bodyTemplateMain(argv),
  },
  {
    name: 'frame',
    usage: 'frame [--port <n>] [--hub <url>] [--hub-token-file <path>] [--assets <dir>] | frame preview [--to <url>] [--token-file <path>]',
    run: async (argv) => (await import('../frame/serve.js')).frameMain(argv, { out: (text) => void process.stdout.write(text), err: (text) => void process.stderr.write(text) }),
  },
  {
    name: 'frame-probe',
    hidden: true,
    usage: 'frame-probe [--port <n>]',
    run: async (argv) => (await import('../frame/probe.js')).frameProbeMain(argv, { out: (text) => void process.stdout.write(text), err: (text) => void process.stderr.write(text) }),
  },
  {
    name: 'story',
    hidden: true,
    usage: 'story related <owner/repo> <N> | story file <owner/repo> --parent <epic> --title <t> --body-file <f> | story move <from-repo> <to-repo> <N>... | story edges <owner/repo>',
    run: async (argv) => argv[0] === 'edges'
      ? (await import('./commands/story-edges-cli.js')).storyEdgesMain(argv.slice(1))
      : (await import('./commands/story-related-cli.js')).storyMain(argv),
  },
  {
    name: 'verify-live',
    hidden: true,
    usage: 'verify-live <merge sha>',
    run: async (argv) => (await import('./commands/verify-live.js')).verifyLiveMain(argv),
  },
  {
    name: 'done-check',
    hidden: true,
    usage: 'done-check <owner/repo> <pr> [--at <merge sha>] [--repo-dir <dir>] [--item-timeout <minutes>] | done-check --lint <body-file>',
    run: async (argv) => (await import('../done-check/done-check.js')).doneCheckMain(argv),
  },
  {
    name: 'swarm',
    hidden: true,
    usage: 'swarm <feature>/<name> --n <count> --env <machine id> [--sha <40 hex>] [--parallel <k>]',
    run: async (argv) => (await import('./commands/swarm-cli.js')).swarmMain(argv),
  },
  {
    name: 'doctor',
    usage: 'doctor [--registry <path>] [--config <path>] [--write] | doctor --offline',
    run: async (argv, { entryUrl }) => (await import('./commands/doctor-cli.js')).doctorMain(argv, fileURLToPath(new URL('../', entryUrl))),
  },
  {
    name: 'health',
    usage: 'health [--json] [--hub <url>] [--config <path>]',
    run: async (argv) => (await import('./commands/health-cli.js')).healthMain(argv),
  },
  {
    name: 'request-times',
    hidden: true,
    usage: 'request-times --log <file> --now <epoch ms>',
    run: async (argv) => (await import('./commands/request-times.js')).requestTimesMain(argv, io),
  },
  {
    name: 'raptor',
    hidden: true,
    usage: 'raptor candidates --base <ref> --head <ref> [--limit <n>] [--json]',
    run: async (argv) => {
      const [{ raptorMain }, { ports }] = await Promise.all([import('./commands/raptor-cli.js'), import('../ports/index.js')])
      return raptorMain(argv, io, { git: ports().git, cwd: process.cwd() })
    },
  },
  {
    name: 'design',
    hidden: true,
    usage: 'design judge <dir> [--config <path>] | design render --out <dir> [--fixtures <dir>] [--only <name>] | design loop <frame|picker> --out <dir> [--rounds <n>] [--bar <n>] [--config <path>]',
    run: async (argv, { entryUrl }) => {
      if (argv[0] === 'render') {
        const [{ designMain }, { createRendererOpener, renderPaths }] = await Promise.all([import('./commands/design-cli.js'), import('../adapters/design-render.js')])
        const { fixturesDir, ...paths } = renderPaths(entryUrl)
        return designMain(argv, io, { render: { fixturesDir, openRenderer: createRendererOpener(paths) } })
      }
      const [{ designMain }, { createCommandJudge, defaultJudgeCommand }, { loadConfig }] = await Promise.all([import('./commands/design-cli.js'), import('../adapters/design-judge.js'), import('../config/config.js')])
      if (argv[0] === 'loop') {
        const parsed = parseCommandArgs(argv.slice(1), { options: { out: { type: 'string' }, rounds: { type: 'string' }, bar: { type: 'string' } }, allowPositionals: true }, io, 'usage: design loop <frame|picker> --out <dir> [--rounds <n>] [--bar <n>] [--config <path>]')
        if (parsed === undefined) return 2
        const config = existsSync(parsed.configPath) ? loadConfig(parsed.configPath) : undefined
        const [{ createRendererOpener, renderPaths }, { createLoopAdapters }] = await Promise.all([import('../adapters/design-render.js'), import('../adapters/design-loop.js')])
        const { fixturesDir, ...paths } = renderPaths(entryUrl)
        const root = fileURLToPath(new URL('../', entryUrl))
        const judgeCommand = (config?.designJudge?.command ?? defaultJudgeCommand(resolve(parsed.values.out ?? '.'))) as [string, ...string[]]
        return designMain(argv, io, {
          judge: createCommandJudge(judgeCommand, config?.designJudge?.timeoutMs),
          render: { fixturesDir, openRenderer: createRendererOpener(paths) },
          loop: createLoopAdapters({ root, ...(config?.designLoop === undefined ? {} : { command: config.designLoop.command as [string, ...string[]], ...(config.designLoop.timeoutMs === undefined ? {} : { timeoutMs: config.designLoop.timeoutMs }) }) }),
        })
      }
      const { configPath, positionals } = parseConfigArgs(argv.slice(1), { options: {}, allowPositionals: true })
      const configured = existsSync(configPath) ? loadConfig(configPath).designJudge : undefined
      const command = (configured?.command ?? defaultJudgeCommand(resolve(positionals[0] ?? '.'))) as [string, ...string[]]
      return designMain(['judge', ...positionals], io, { judge: createCommandJudge(command, configured?.timeoutMs) })
    },
  },
  {
    name: 'server-stop',
    usage: 'server-stop --pid <pid> [--pid <pid>] [--thread <id>]',
    hidden: true,
    // docketship#350: stops a thread's preview servers once the thread is quiet, on the limits Settings holds; a pinned thread's servers stay up.
    run: async (argv, { entryUrl }) => {
      const [{ serverStopMain }, { nodeServerStopPorts }, { ports }, { fileURLToPath }] = await Promise.all([import('./commands/server-stop-cli.js'), import('../adapters/server-stop.js'), import('../ports/index.js'), import('node:url')])
      return serverStopMain(argv, io, nodeServerStopPorts(ports().env, fileURLToPath(entryUrl)))
    },
  },
  {
    name: 'tailnet',
    hidden: true,
    usage: 'tailnet recover [--dry-run] [--json]',
    run: async (argv) => {
      const [{ tailnetMain }, { nodeTailnetRecoverPorts }] = await Promise.all([import('./commands/tailnet-recover-cli.js'), import('../adapters/tailnet-recover.js')])
      return tailnetMain(argv, io, nodeTailnetRecoverPorts())
    },
  },
  {
    name: 't3-links',
    hidden: true,
    usage: 't3-links [--within <days>] [--json] [--notify] [--t3 <path>] | t3-links install [--hour <0-23>] [--t3 <path>]',
    run: async (argv, { entryUrl }) => {
      if (argv[0] === 'install') {
        const [{ t3LinksInstallMain }, { homedir }, { fileURLToPath }] = await Promise.all([import('./commands/t3-links-install.js'), import('node:os'), import('node:url')])
        return t3LinksInstallMain(argv.slice(1), { home: homedir(), nodePath: process.execPath, cliPath: fileURLToPath(entryUrl), log: io.out })
      }
      const [{ t3LinksMain }, { nodeT3LinksPorts }] = await Promise.all([import('./commands/t3-links-cli.js'), import('../adapters/t3-links.js')])
      return t3LinksMain(argv, io, nodeT3LinksPorts())
    },
  },
  {
    name: 'row-log',
    hidden: true,
    usage: 'row-log audit [--since <iso date>] [--db <path>] [--json]',
    run: async (argv) => (await import('./commands/row-log-audit-cli.js')).rowLogMain(argv, io),
  },
  {
    name: 'metrics',
    hidden: true,
    usage: 'metrics paths [--since <iso date>] [--until <iso date>] [--repo <owner/repo>] [--kind story|epic] [--top <n>] [--archive <dir>] [--journal <dir>] [--json] [--config <path>]',
    run: async (argv) => (await import('./commands/metrics-paths-cli.js')).metricsCommand(argv, io),
  },
  {
    name: 'close-claimed-audit',
    hidden: true,
    usage: 'close-claimed-audit [--days <n>] [--journal <file>]',
    run: async (argv) => (await import('./commands/close-claimed-audit-cli.js')).closeClaimedAuditMain(argv, io),
  },
  {
    name: 'blocked-claims-audit',
    hidden: true,
    usage: 'blocked-claims-audit [--t3-db <path>]',
    run: async (argv) => (await import('./commands/blocked-claims-audit-cli.js')).blockedClaimsAuditMain(argv, io),
  },
  {
    name: 'hook',
    hidden: true,
    usage: 'hook goal-stop-cap',
    run: async (argv) => (await import('../hooks/hook-cli.js')).hookMain(argv),
  },
  {
    name: 'policy',
    hidden: true,
    usage: 'policy [--config <path>] [--scope <scope>] <repo>',
    run: async (argv) => (await import('./commands/policy-cli.js')).policyMain(argv),
  },
  {
    name: 'sandbox',
    hidden: true,
    usage: 'sandbox up [--json] | sandbox down | sandbox status | sandbox t3 stop|start',
    run: async (argv, { entryUrl }) => (await import('../sandbox/commands.js')).sandboxCommand(argv, entryUrl),
  },
  {
    name: 'drive',
    hidden: true,
    usage: 'drive snapshot | drive click <row> <action> | drive screenshot <path> | drive record start | drive record stop <path>',
    run: async (argv, { entryUrl }) => (await import('../sandbox/commands.js')).driveCommand(argv, entryUrl),
  },
  {
    name: 'threads',
    hidden: true,
    usage: 'threads [--config <path>]',
    run: async (argv) => (await import('./commands/threads-cli.js')).threadsMain(argv),
  },
  {
    name: 'bind',
    hidden: true,
    usage: 'bind <threadId> <subject> [--config <path>]',
    run: async (argv) => (await import('./commands/bind-cli.js')).bindMain(argv),
  },
  {
    name: 'worktree-cleanup',
    hidden: true,
    usage: 'worktree-cleanup <repo dir> <owner/repo> [--root <dir>]... [--apply]',
    run: async (argv) => (await import('./commands/worktree-cleanup-cli.js')).worktreeCleanupMain(argv),
  },
  {
    name: 'hub',
    usage: 'hub serve [--port N] [--host <address>] | hub sandbox [--json] [--no-app-broker] | hub heap [--gc] [--url <url>] [--token <token>] | hub get <path> [--url <url>] [--token <token>] | hub call <service>[/<id>]:<verb> [json] [--url <url>] [--token <token>]',
    run: async (argv) => (await import('../../packages/hub/src/cli-main.ts')).hubMain(argv),
  },
  {
    name: 'agent',
    usage: 'agent run --hub <url> [--harness t3|claude-code]',
    run: async (argv) => (await import('../../packages/agent/src/cli-main.ts')).agentMain(argv),
  },
  {
    name: 'gh',
    hidden: true,
    usage: 'gh get <owner/repo> issues|issue <n>|pulls|pull <n>|checks <n> [--url <url>] [--token <token>]',
    run: async (argv) => (await import('../../packages/hub/src/cli-main.ts')).ghMain(argv),
  },
  {
    name: 'lesson',
    hidden: true,
    usage: 'lesson <id> [--json] [--url <url>] [--token <token>] | lesson backfill --from <MISTAKES.md> [--repo <owner/repo|*>] [--dry-run] [--url <url>] [--token <token>] | lesson compact --closed [--repo <owner/repo>] [--dry-run] [--rekey-only] [--url <url>] [--token <token>] | lesson rows --check [--url <url>] [--token <token>]',
    run: async (argv) => (await import('../../packages/hub/src/cli-main.ts')).lessonMain(argv),
  },
  {
    name: 'gh-token',
    hidden: true,
    usage: 'gh-token <owner/repo> [--json] [--url <url>] [--token <token>]',
    run: async (argv) => (await import('../../packages/hub/src/cli-main.ts')).ghTokenMain(argv),
  },
  {
    name: 'setup',
    usage: 'setup [--port <n>] [--harness t3|claude-code] [--hub-only] [--dry-run] [--yes]',
    run: async (argv) => (await import('./setup.js')).setupCommand(argv),
  },
  {
    name: 'update',
    usage: 'update [--dry-run]',
    run: async (argv) => (await import('./update.js')).updateCommand(argv),
  },
  {
    name: 'github-app',
    hidden: true,
    usage: 'github-app register [--port <n>] [--homepage <https://github.com/owner/repo>] | github-app check [--registry <path>]',
    run: async (argv) => (await import('./github-app.js')).githubAppCommand(argv),
  },
  {
    name: 'hooks',
    usage: 'hooks install [--with-ask-gate] [--dry-run] [--yes] | hooks uninstall [--dry-run] [--yes]',
    run: async (argv) => (await import('./hooks.js')).hooksCommand(argv),
  },
  {
    name: 'skills',
    hidden: true,
    usage: 'skills install [--dry-run] [--yes]',
    run: async (argv) => (await import('./skills.js')).skillsCommand(argv),
  },
  {
    name: 'uninstall',
    usage: 'uninstall [--dry-run] [--purge] [--yes]',
    run: async (argv) => (await import('./uninstall.js')).uninstallCommand(argv),
  },
  {
    name: 'join',
    usage: 'join <pairing code> [--harness t3|claude-code]',
    run: async (argv) => (await import('./join.js')).joinCommand(argv),
  },
  {
    name: 'brief',
    hidden: true,
    usage: 'brief post <owner/repo> <number> --file <path> [--pr] [--head <sha>] | brief backfill [--apply]',
    run: async (argv) => (await import('./commands/brief-cli.js')).briefMain(argv),
  },
  {
    name: 'card-audit',
    hidden: true,
    usage: 'card-audit snapshot [--hub <url>] [--out <dir>] [--bundle <dir>] | card-audit grade <run-dir> [--vision]',
    run: async (argv) => (await import('./commands/card-audit-cli.js')).cardAuditMain(argv),
  },
  {
    name: 'run',
    hidden: true,
    usage: 'run post <owner/repo> <number> --file <json> | run backfill [--apply] [--config <path>]',
    run: async (argv) => (await import('./commands/run-cli.js')).runMain(argv),
  },
  {
    name: 'scorecard',
    hidden: true,
    usage: 'scorecard backfill [--since <N>d] [--until <ISO time>] [--dry-run] [--config <path>]',
    // docketship#4094, #4162: asks the hub to write `ext.humanCommits` into every open PR row it serves. docketship#4095: and the scorecard's day rows for the window.
    run: async (argv) => (await import('./commands/scorecard-cli.js')).scorecardMain(argv),
  },
  {
    name: 'rule',
    hidden: true,
    usage: 'rule <file> [--autostart] [--bare] [--no-slash-goal] [--no-stop-hook] [--no-ask-tool] [--no-mcp]',
    run: async (argv) => (await import('./commands/rule-cli.js')).ruleMain(argv),
  },
  {
    name: 'digest',
    hidden: true,
    usage: 'digest --repo <owner/repo> [--hub-store <path>] [--config <path>]',
    // docketship#4096: prints the repo's daily status from the hub store, read-only: the four autonomy rates against their 14-day normal, rows by section, launches since 00:00 UTC. No model call.
    run: async (argv) => (await import('./commands/digest-cli.js')).digestMain(argv),
  },
]

/** The text `docketship help` and a bare `docketship` print: a readable command list (every command with `all`), plus global options. */
export function helpText(all = false): string {
  const entries = COMMANDS.filter((entry) => all || entry.hidden !== true)
  const lines = [
    'usage: docketship <command> [options]',
    '',
    all ? 'All commands:' : 'Commands:',
    ...entries.map((entry) => `  ${entry.usage}`),
    '',
    'Options:',
    '  --help [--all]   Show commands (--all includes internal commands)',
    '  --version        Print the docketship version',
  ]
  return lines.join('\n')
}
