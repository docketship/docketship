import { githubAppMain, realGithubAppDeps } from '../adapters/github-app-register.js'

/** The `github-app` command: `github-app register` registers this install's own GitHub App through GitHub's manifest flow (docketship#3663). */
export async function githubAppCommand(args: string[]): Promise<number> {
  // docketship#134: `github-app check` reports the App permissions each registered repo's installation lacks.
  if (args[0] === 'check') return (await import('./commands/github-app-check.js')).githubAppCheckMain(args.slice(1))
  return githubAppMain(args, realGithubAppDeps((line) => console.log(line), (line) => console.error(line)))
}
