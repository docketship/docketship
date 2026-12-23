// The rule names `RULE_NAMES` lists that no automation class owns (docketship#2366). `tests/unit/sync/automation-owner.test.ts` checks every rule is either in `CLASS_OF_RULE` (read through `automationClassOf`) or here.

/** docketship#2366: rules written as a record of something that already happened, so no runner decides them and no class owns them (reqts/hub-automation.md, "Rule classes"). A bridge and the hub both write them from the action that caused them. */
export const NON_DECISION_RULES: ReadonlySet<string> = new Set([
  // The owner's Settle press on a row (bridge `settleRowThread`, hub `row-thread-verbs.ts`); the settle class's archive reconcile reads it.
  'settle-row',
  // The owner's Stop press (bridge `actions.ts`, hub `row-thread-verbs.ts`); the settle-cancelled rule reads it.
  'stop-request',
  // Written after an auto-merge lands (`postMergeTrigger`), by whichever process ran the github class; the launch class's post-merge pick reads it.
  'post-merge-intent',
  // reqts/queue-merge-landing.md: the hub's landing module writes both, from the merger's hooks and the merged delivery; no runner decides them.
  'merge-queued',
  'merge-landed',
  // docketship#4082: the owner's pause and resume of a repo's merge lane (hub `merge-lane-service.ts`); the lane reads them, no runner decides them.
  'merge-pause',
  'merge-resume',
  // docketship#5280: the hub's merge effect writes one when GitHub accepted the lane's `update-branch`, keyed by the head the lane offered; the lane reads it, no runner decides it.
  'merge-updated',
  // docketship#3834: the answer pass records a thread that asked a question outside the owner-only list (reqts/answer-pass.md, "Tier 0"); no runner decides it.
  'brief-defect',
  // reqts/merge-batch.md: one record per batch transition, written by the hub's batch service (docketship#4084); no runner decides it.
  'batch',
  // docketship#5151: the batch service writes one beside `heal:batch-failed`, naming the candidate sha the blamed PR's red check ran on; the Fix brief reads it, no runner decides it.
  'batch-candidate',
  // docketship#4090: the hub's recurring service records one per due instant of a repo file's `recurring:` entry, under an effect claim; no runner decides it.
  'recurring',
  // docketship#303: the hub's daily status review records one per due day, under an effect claim; no runner decides it.
  'status-review',
  // docketship#318: a press of Dismiss on the morning status-review card writes one, keyed by the report's due instant; no runner decides it.
  'ready-approval-answered',
  'status-review-dismissed',
  // docketship#4824: the hub's settle runner writes one when a repo's policy gains or drops `verify`; the derive reads it, no runner decides it.
  'verify-armed',
])
