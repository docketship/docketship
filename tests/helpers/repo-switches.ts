import { act } from '@testing-library/react'
import { holdRepoSwitches } from '../../src/page/repo-switches.js'

/** Turns on only `on`, as the hub's switches would read with every other repo off. */
export function onlyReposOn(...on: string[]): void {
  act(() => holdRepoSwitches([...on.map((repo) => ({ repo, enabled: true })), { repo: 'off/off', enabled: false }]))
}

/** Turns `off` off beside the repos in `on`. */
export function reposOff(on: readonly string[], ...off: string[]): void {
  act(() => holdRepoSwitches([...on.map((repo) => ({ repo, enabled: true })), ...off.map((repo) => ({ repo, enabled: false }))]))
}
