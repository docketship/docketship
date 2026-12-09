// Row lifecycle (reqts/row-lifecycle.md §1.7, §7): every write route admits a request only if its action is in the row's current list.
import type { ActionRequest, AdmitResult, Row } from './model.js';

/** Pure. `ok` when `row` lists `request.op` and the action is not disabled; otherwise the reason. */
export function admit(row: Row, request: ActionRequest): AdmitResult {
  if (request.subject !== row.key) return { ok: false, reason: `request names ${request.subject}, row is ${row.key}` };
  const action = row.presentation.actions.find((a) => a.op === request.op);
  if (action === undefined) return { ok: false, reason: `${request.op} is not available on this row` };
  if (action.disabled !== undefined) return { ok: false, reason: action.disabled };
  return { ok: true };
}
