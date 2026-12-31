// docketship#5082: the browser entry of the /v2 Rows visual harness. Mounts `RowsV2` on the mockup's fixture rows with no hub. `tests/browser/rows-layout.test.ts` bundles it and takes the screenshots.
import { createRoot } from 'react-dom/client'
import { setOwner } from '../../../src/core/owner.js'
import { RowsV2 } from '../../../src/page/v2/rows-v2.js'
import { branchRowFixture, EXPAND_NUMBERS, rowsV2FixtureProps } from './preview-fixtures.ts'
import { withViews } from './views-fixtures.ts'

// The page learns the owner from `GET /api/env`; the harness reads none, so it installs the mockup's owner.
setOwner({ login: 'jamesvillarrubia', name: 'James' })
const root = document.getElementById('app')
if (root !== null) {
  // `#notices`: the notice stack and the MORE menu's build line, for screenshots (the first read fails, so the connection card shows).
  const RECONNECTING: 'reconnecting' = 'reconnecting'
  const notices = location.hash === '#notices'
  // `#busy`: a press never settles, so a screenshot can catch the pressed button's busy state.
  // `#branch`: a pushed branch with no PR joins the rows (docketship#425).
  const base = rowsV2FixtureProps(location.hash === '#long', location.hash === '#branch' ? [branchRowFixture()] : [])
  const api = location.hash === '#busy' ? { ...base.api, act: () => new Promise<never>(() => undefined) } : base.api
  // `#expand`: one row of each panel kind starts open (the mockup `rows-expand.html`).
  const initialExpanded = location.hash === '#expand' ? base.initial.rows.filter((r) => EXPAND_NUMBERS.includes(r.number)).map((r) => r.key) : undefined
  // `#epic`, `#deps`, `#flow`: the GROUP control's three bodies and the FLOW board, opened by their stored choice.
  const mode = location.hash === '#epic' ? 'epic' : location.hash === '#deps' ? 'deps' : location.hash === '#flow' ? 'flow' : null
  const viewed = mode === null ? { ...base, api } : withViews(base, mode)
  const props = { ...viewed, loadBuild: async () => '7a6fb4bfc2d1', ...(notices ? { firstLoadFailure: RECONNECTING } : {}), ...(initialExpanded === undefined ? {} : { initialExpanded }) }
  createRoot(root).render(<RowsV2 {...props} />)
}
