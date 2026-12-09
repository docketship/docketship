import { homedir } from 'node:os'
import { resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import type { Readable, Writable } from 'node:stream'
import { parseConfigArgs } from '../cli/args.js'
import { buildOnboardContext, defaultCheckoutRoots } from './context.js'
import { detectAll, writeMachineConfig, type MachineAnswers } from './steps.js'
import type { OnboardContext, StepReport } from './types.js'
import { DEFAULT_MAX_THREADS } from '../launch/start-queue.js'
import { ports } from '../ports/index.js'

// ONBOARD-2 (#3): `docketship init` runs the two steps that must finish before the hub can start (Who, This machine) in the terminal,
// then names the command that starts the hub, whose `/v2/setup` page holds the rest (reqts/onboarding-wizard.md, Decision 2).

export interface InitSeams {
  log: (line: string) => void
  /** ONBOARD-14 (#223): asks one question on the terminal and resolves to the typed line, or `fallback` for an empty one. Absent without a TTY: init then asks nothing. */
  ask?: (question: string, fallback: string) => Promise<string>
  /** True when `--checkouts` was passed; init then skips the checkouts prompt. */
  checkoutsFlagged?: boolean
}

const DEFAULT_PROVIDER_ANSWER = 'claudeAgent / claude-sonnet-5-5'


/** `~/code` for a typed `~`, the absolute path otherwise. */
function expandHome(dir: string, home: string = homedir()): string {
  return resolve(dir === '~' ? home : dir.startsWith('~/') ? `${home}/${dir.slice(2)}` : dir)
}

function tildeForm(dir: string, home: string = homedir()): string {
  return dir === home ? '~' : dir.startsWith(`${home}/`) ? `~/${dir.slice(home.length + 1)}` : dir
}

/** The mockup's three questions (reqts/onboarding-wizard-mockup.html). A provider answer is `instance / model`; a cap is a positive integer; a bad answer is asked again. */
async function askMachineAnswers(ctx: OnboardContext, seams: Required<Pick<InitSeams, 'ask' | 'log'>> & Pick<InitSeams, 'checkoutsFlagged'>): Promise<MachineAnswers> {
  const answers: MachineAnswers = {}
  if (seams.checkoutsFlagged === true) {
    answers.checkoutRoots = ctx.checkoutRoots
  } else {
    const first = ctx.checkoutRoots[0]
    answers.checkoutRoots = [expandHome(await seams.ask('Where do your checkouts live?', first === undefined ? '~/code' : tildeForm(first)))]
  }
  for (;;) {
    const reply = await seams.ask('Default provider for new threads', DEFAULT_PROVIDER_ANSWER)
    const [instanceId, model, ...rest] = reply.split('/').map((part) => part.trim())
    if (instanceId !== undefined && instanceId !== '' && model !== undefined && model !== '' && rest.length === 0) {
      answers.provider = { instanceId, model }
      break
    }
    seams.log('Answer as "instance / model", for example claudeAgent / claude-sonnet-5-5.')
  }
  for (;;) {
    const reply = await seams.ask('Max threads running at once', String(DEFAULT_MAX_THREADS))
    if (/^[1-9]\d*$/.test(reply.trim())) {
      answers.maxThreads = Number(reply.trim())
      break
    }
    seams.log('Answer with a whole number of 1 or more.')
  }
  return answers
}

/** A line-by-line prompter over `input`/`output`: prints `? question [default] `, resolves to the typed line or the default. `close` releases the input. */
export function promptsFor(input: Readable, output: Writable): { ask: NonNullable<InitSeams['ask']>; close: () => void } {
  const rl = createInterface({ input, output, terminal: false })
  const lines = rl[Symbol.asyncIterator]()
  return {
    ask: async (question, fallback) => {
      output.write(`? ${question} [${fallback}] `)
      const next = await lines.next()
      const typed = next.done === true ? '' : next.value.trim()
      return typed === '' ? fallback : typed
    },
    close: () => rl.close(),
  }
}

function whoInstructions(report: StepReport): string[] {
  const { detection } = report
  if (detection.status !== 'gap') return []
  const gap = detection.gap as { kind: string; scope?: string }
  if (gap.kind === 'missing-scope') return [`Step 1 (Who): your gh token lacks the ${gap.scope} scope. Run: gh auth refresh -s ${gap.scope}`, 'Then run docketship init again; it re-detects every step.']
  return ['Step 1 (Who): gh is not signed in. Run: gh auth login', 'Then run docketship init again; it re-detects every step.']
}

/** Runs steps 1 and 2, then names the hub command. Resolves to the process exit code. */
export async function initMain(ctx: OnboardContext, seams: InitSeams): Promise<number> {
  const { log } = seams
  const reports = await detectAll(ctx)
  const [who, machine] = reports
  if (who !== undefined && who.detection.status !== 'done') {
    for (const line of whoInstructions(who)) log(line)
    if (who.detection.status === 'blocked') log(`Step 1 (Who): ${who.detection.reason}`)
    return 1
  }
  if (machine !== undefined && machine.detection.status === 'blocked') {
    log(`Step 2 (This machine): ${machine.detection.reason}`)
    return 1
  }
  if (machine?.detection.status === 'gap') {
    const answers = seams.ask === undefined ? {} : await askMachineAnswers(ctx, { ask: seams.ask, log, ...(seams.checkoutsFlagged === undefined ? {} : { checkoutsFlagged: seams.checkoutsFlagged }) })
    writeMachineConfig(ctx, ports().env.all(), answers)
    log(`Step 2 (This machine): wrote ${ctx.configPath} and an empty registry at ${ctx.registryPath}`)
  } else {
    log(`Step 1 (Who): ${who?.detection.status === 'done' ? who.detection.summary : ''}`)
    log(`Step 2 (This machine): ${machine?.detection.status === 'done' ? machine.detection.summary : ''}`)
  }
  log('Next: start the hub with `docketship hub serve`, then open its /v2/setup page for the rest: Repos, Repo setup, Events, First view.')
  return 0
}

/** The context `docketship init` builds from its flags: `--config`, `--t3-url`, `--checkouts`. */
export function initContext(args: string[], env: NodeJS.ProcessEnv = ports().env.all()): OnboardContext {
  const { values } = parseConfigArgs(args, { options: { 't3-url': { type: 'string' }, checkouts: { type: 'string' } } })
  const { checkouts, config: configPath, 't3-url': t3Url } = values
  return buildOnboardContext({
    env,
    ...(configPath === undefined ? {} : { configPath }),
    ...(t3Url === undefined ? {} : { t3Url }),
    checkoutRoots: checkouts === undefined ? defaultCheckoutRoots(env) : [checkouts],
  })
}
