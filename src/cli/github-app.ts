import { githubAppMain, realGithubAppDeps } from '../adapters/github-app-register.js'

/** The `github-app` command: `github-app register` registers this install's own GitHub App through GitHub's manifest flow (docketship#3663). */
export async function githubAppCommand(args: string[]): Promise<number> {
  return githubAppMain(args, realGithubAppDeps((line) => console.log(line), (line) => console.error(line)))
}
