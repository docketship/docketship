import { hubMachine } from './hub-machine.js'
import type { SetupApi } from './setup-types.js'

/** #2361: the real `SetupApi`, the hub's `setup` service. #2931: a page whose shell names no hub has no server for these calls (the bridge that served `/api/setup/*` is gone), so each call throws. */
const current = (): SetupApi => {
  const machine = hubMachine()
  if (machine === null) throw new Error('the page shell names no hub')
  return machine.setup
}
export const setupApi: SetupApi = {
  load: async () => current().load(),
  applyRepos: async (repos) => current().applyRepos(repos),
  applyRepoSetup: async (rows) => current().applyRepoSetup(rows),
  declineApp: async (repo) => current().declineApp(repo),
  untrack: async (repo) => current().untrack(repo),
  signIn: async () => current().signIn(),
  openFirstView: async () => current().openFirstView(),
}
