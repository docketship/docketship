// #981: one owner records a repo/check intent before finding or filing its blocker.
import { z } from 'zod'
import { repoWideCheckFailures } from '../../../../src/core/facts.js'
import { waitReason } from '../../../../src/core/automation.js'
import { filingLabels } from '../../../../src/core/filing-labels.js'
import type { AutomationRecord, GithubSnapshot, LedgerSnapshot, Row } from '../../../../src/core/model.js'
import type { GitHubPort } from '../../../../src/ports/index.js'
import { ensureLabels } from '../../../../src/github-writes/ensure-labels.js'
import { readLiveIssue } from '../../../../src/github-writes/marker-sync.js'
import { planStatusWrite, storyMarkerOf } from '../../../../src/producer/common/status-comment.js'
import { statusWriteCalls } from '../../../../src/producer/picker/issue-marker-write.js'
import { readRequiredChecks } from './github-reads.js'

import { errorMessage } from '../../../../src/util/errors.js'
export interface SharedCheckDeps {
  gh: Pick<GitHubPort, 'run'>
  ownerOnly: (run: () => Promise<void>) => Promise<void>
  readLedger: () => LedgerSnapshot
  recordAutomation: (record: AutomationRecord, commandId: string) => void
  newId: () => string
  now: () => Date
  warn: (message: string) => void
  changed: (repo: string) => void
  /** docketship#1689: the repo's story-scope risk from the resolved policy; undefined for an unregistered repo. */
  risk: (repo: string) => string | undefined
}

const issueSchema = z.object({ number: z.number().int().positive(), title: z.string(), body: z.string().nullable().optional() })
const issueValue = z.object({ number: z.number().int().positive(), created: z.boolean() })
const keyOf = (repo: string, name: string): string => JSON.stringify([repo.toLowerCase(), name])
const titleOf = (name: string): string => `Shared required check \`${name}\` fails on every open PR`
const provenance = (key: string): string => `<!-- docketship:shared-check ${Buffer.from(key).toString('base64url')} -->`

function namesCheck(title: string, name: string): boolean {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(?:^|[^a-z0-9_])${escaped}(?:$|[^a-z0-9_])`, 'i').test(title)
}

function sameMarker(a: ReturnType<typeof storyMarkerOf>, b: GithubSnapshot['issues'][number]['marker']): boolean {
  if (a.kind !== 'valid') return b === null
  return b !== null && a.rawStatus === b.rawStatus && a.reason === b.reason && a.until === b.until && (a.confirmedAt ?? null) === b.confirmedAt && JSON.stringify(a.refs ?? []) === JSON.stringify(b.refs ?? [])
}

/** Only a full, stable read of every open PR can authorize a repo-wide write. */
/** The rows the shared checks read: every row, or (docketship#2633) one lookup by subject key so a caller builds no list. */
export type SharedCheckRows = readonly Row[] | ((key: string) => Row | undefined)

export async function reconcileSharedChecks(deps: SharedCheckDeps, github: GithubSnapshot, rows: SharedCheckRows): Promise<Map<string, Set<string>>> {
  const rowOf = typeof rows === 'function' ? rows : (key: string): Row | undefined => rows.find((r) => r.key === key)
  const passedRefs = new Map<string, Set<string>>()
  if (github.problem !== null) return passedRefs
  await deps.ownerOnly(async () => {
    const repos = [...new Set(github.prs.map((pr) => pr.repo.toLowerCase()))]
    for (const repo of repos) {
      try {
        const held = github.prs.filter((p) => p.repo.toLowerCase() === repo)
        const prior = deps.readLedger().automation.filter((r) => r.rule === 'shared-check-issue' && r.threadId === repo)
        // A green rollup cannot contain a failing required check. Avoid a per-PR read on healthy repos.
        if (prior.length === 0 && (held.length < 2 || held.some((p) => p.checks === 'success'))) continue // whole rollup on purpose: a green rollup holds no failing required check
        const prs = await readRequiredChecks(deps.gh, repo)
        if (prs.length !== held.length || prs.some((p) => !held.some((h) => h.number === p.number && h.headSha === p.headSha))) continue
        const failures = repoWideCheckFailures(prs)
        if (failures.length === 0 && prior.length === 0) continue
        const raw = (await deps.gh.run(['api', '--paginate', `repos/${repo}/issues?state=open&per_page=100`, '--jq', '.[] | select(.pull_request == null) | {number,title,body}'], { repo })).stdout
        const open = raw.split('\n').filter((s) => s.trim()).map((s) => issueSchema.parse(JSON.parse(s)))
        const subjects = new Set(held.flatMap((pr) => pr.closes))
        const affected = new Set(github.issues.filter((i) => i.repo.toLowerCase() === repo && subjects.has(i.key)).map((i) => i.number))
        for (const name of failures) {
          const key = keyOf(repo, name)
          const existing = deps.readLedger().automation.find((r) => r.rule === 'shared-check-issue' && r.threadId === repo && r.key === key)
          let filed = existing?.value == null ? null : issueValue.parse(JSON.parse(existing.value))
          if (filed === null) {
            if (!deps.readLedger().automation.some((r) => r.rule === 'shared-check-intent' && r.threadId === repo && r.key === key)) {
              deps.recordAutomation({ threadId: repo, rule: 'shared-check-intent', key, value: null, at: deps.now().toISOString() }, deps.newId())
            }
            const match = open.find((i) => !affected.has(i.number) && namesCheck(i.title, name))
            if (match !== undefined) filed = { number: match.number, created: match.body?.includes(provenance(key)) === true }
            else {
              const body = `${provenance(key)}\nRequired check \`${name}\` fails on every open PR:\n\n${prs.map((p) => `- #${p.number}`).join('\n')}\n`
              const labels = filingLabels({ finding: 'red-check', risk: deps.risk(repo) })
              await ensureLabels(deps.gh, repo, labels)
              const result = issueSchema.parse(JSON.parse((await deps.gh.run(['api', `repos/${repo}/issues`, '-X', 'POST', '-f', `title=${titleOf(name)}`, '-f', `body=${body}`, ...labels.flatMap((label) => ['-f', `labels[]=${label}`])])).stdout))
              filed = { number: result.number, created: true }
              open.push(result)
              deps.changed(repo)
            }
            deps.recordAutomation({ threadId: repo, rule: 'shared-check-issue', key, value: JSON.stringify(filed), at: deps.now().toISOString() }, deps.newId())
          }
          // A closed recorded issue is spent, not a reason to file another one.
          if (!open.some((i) => i.number === filed!.number)) continue
          const ref = `${repo}#${filed.number}`
          for (const issue of github.issues) {
            if (issue.repo.toLowerCase() !== repo || issue.kind !== 'story' || issue.state !== 'open' || !subjects.has(issue.key)) continue
            const row = rowOf(issue.key)
            const thread = row?.state.kind === 'busy' && 'thread' in row.state.work ? row.state.work.thread.threadId : 'shared-check'
            const reason = waitReason({ kind: 'merge', ref: `#${filed.number}`, trigger: 'close' }, thread)
            const live = await readLiveIssue(deps.gh, repo, issue.number)
            if (live.state !== 'open') continue
            const marker = storyMarkerOf(live.body, live.comments.map((c) => c.body))
            if (marker.kind === 'valid' && marker.status === 'blocked' && (marker.refs ?? []).includes(ref)) continue
            // Never replace a person's other wait, or a newer marker than the snapshot.
            if (!sameMarker(marker, issue.marker) || (marker.kind === 'valid' && marker.status !== 'active' && marker.status !== 'ready')) continue
            if (!deps.readLedger().automation.some((r) => r.rule === 'shared-check-wait' && r.threadId === repo && r.key === issue.key && r.value === ref)) {
              deps.recordAutomation({ threadId: repo, rule: 'shared-check-wait', key: issue.key, value: ref, at: deps.now().toISOString() }, deps.newId())
            }
            const write = planStatusWrite(live.body, live.comments, { status: 'blocked', reason, refs: [ref], confirmedAt: deps.now().toISOString() })
            for (const call of statusWriteCalls(repo, issue.number, write)) await deps.gh.run(call)
            if (write.kind !== 'noop') deps.changed(repo)
          }
        }
        // Only issues we created are ours to close; a reused issue may track other work.
        const groups = new Map<number, { created: boolean; names: string[] }>()
        for (const record of deps.readLedger().automation.filter((r) => r.rule === 'shared-check-issue' && r.threadId === repo)) {
          if (record.key === null || record.value === null) continue
          const [recordRepo, name] = z.tuple([z.string(), z.string()]).parse(JSON.parse(record.key))
          const filed = issueValue.parse(JSON.parse(record.value))
          if (recordRepo !== repo || !open.some((i) => i.number === filed.number)) continue
          const group = groups.get(filed.number) ?? { created: false, names: [] }
          group.created ||= filed.created
          group.names.push(name)
          groups.set(filed.number, group)
        }
        for (const [number, group] of groups) {
          const passed = group.names.every((name) => prs.some((pr) => {
            const matches = pr.checks.filter((c) => c.name === name)
            return matches.length > 0 && matches.every((c) => c.required && c.state === 'success')
          }))
          if (passed && group.created) {
            await deps.gh.run(['api', `repos/${repo}/issues/${number}`, '-X', 'PATCH', '-f', 'state=closed'])
            deps.changed(repo)
          } else if (passed) {
            // A reused issue can track other work. Release this check's waits without closing it.
            const ref = `${repo}#${number}`
            passedRefs.set(ref, new Set(deps.readLedger().automation.filter((r) => r.rule === 'shared-check-wait' && r.threadId === repo && r.value === ref && r.key !== null).map((r) => r.key!)))
          }
        }
      } catch (error) {
        deps.warn(`shared check reconciliation failed for ${repo}: ${errorMessage(error)}`)
      }
    }
  })
  return passedRefs
}
