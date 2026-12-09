// docketship#5357: the repo filter's "N hidden need you" count on the /v2 sub-pages reads the hub's attention rows; these are the rows a page test feeds it.
import type { AttentionRow } from '../../src/core/attention.js'

/** One owner-queue row (`need: 'answer'`) in `repo`. */
const needRow = (repo: string, n: number): AttentionRow => ({ repo, key: `story:${repo}#${n}`, kind: 'story', title: `Story ${n}`, updatedAt: '2026-11-01T00:00:00Z', presentation: { need: 'answer' } })

/** Two owner-queue rows: one in `acme/app` (shown by `?repos=acme/app`), one in `acme/lib` (hidden by it). */
export const loadAttention = async (): Promise<AttentionRow[]> => [needRow('acme/app', 1), needRow('acme/lib', 2)]
