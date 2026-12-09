import { errorMessage } from '../util/errors.js'
import { initContext, initMain, promptsFor } from '../onboard/init-cli.js'

/** The `init` command: runs the onboarding steps that finish in a terminal, then names the command that starts the hub. */
export async function initCommand(args: string[]): Promise<number> {
  let ctx: ReturnType<typeof initContext>
  try {
    ctx = initContext(args)
  } catch (err) {
    console.error(errorMessage(err))
    return 1
  }
  // ONBOARD-14 (#223): prompts only on a terminal; a pipe or CI run keeps the non-interactive defaults.
  const prompts = process.stdin.isTTY && process.stdout.isTTY ? promptsFor(process.stdin, process.stdout) : undefined
  try {
    return await initMain(ctx, {
      log: (line) => console.log(line),
      checkoutsFlagged: args.includes('--checkouts'),
      ...(prompts === undefined ? {} : { ask: prompts.ask }),
    })
  } finally {
    prompts?.close()
  }
}
