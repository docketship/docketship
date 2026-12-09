import type { LaunchRecord } from '../../src/core/model.js'

/** Whether docketship launched the thread: it has a launch record of any kind but `adopted` (a thread the owner started by hand and bound to a story). The hub reads the same set through `launchedThreadIds` (packages/hub/src/launch-lists.ts). */
export function launchedByDocketship(launches: ReadonlyArray<Pick<LaunchRecord, 'threadId' | 'kind'>>, threadId: string): boolean {
  return launches.some((l) => l.threadId === threadId && l.kind !== 'adopted')
}
