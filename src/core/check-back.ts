// docketship#4458: which of the scheduled tasks bound to a thread are the thread's own check-backs.
// T3's `schedule_task` tool records `created_by = 'agent'`. A task the owner made (`user`) and a webhook task are not check-backs.

/** The fields of a T3 scheduled task the check-back rule reads. */
export interface CheckBackCandidate {
  createdBy?: string
  scheduleType?: string
}

/** True for a task an agent scheduled that is not a webhook. A task whose creator or schedule type the list did not name is not one. */
export function isCheckBack(task: CheckBackCandidate): boolean {
  return task.createdBy === 'agent' && task.scheduleType !== undefined && task.scheduleType !== 'webhook'
}
