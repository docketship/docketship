/**
 * git exports these to hooks (GIT_DIR in a linked worktree's pre-push) and to `git rebase --exec`. A fixture
 * that shells out to git would inherit them and act on this repo instead of its temp dir, so both vitest
 * configs drop them before any worker starts.
 */
const REPO_LOCATION_VARS = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE', 'GIT_PREFIX']

export function dropGitRepoEnv(env: NodeJS.ProcessEnv = process.env): void {
  for (const name of REPO_LOCATION_VARS) delete env[name]
}
