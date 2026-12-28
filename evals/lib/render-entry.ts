// Bundled by lib/brief.ts into evals/.cache/render.mjs, beside a `templates` link to src/templates/, so each run renders the live template files.
// Usage: node render.mjs '<json>' with { brief, autostart, repo, number, title, prNumber }. Prints { brief, rules } as JSON.
import { setOwner } from '../../src/core/owner.js'
import { firstMessage, reviewMessage } from '../../src/templates/briefs.js'
import { renderRule, ruleFiles } from '../../src/templates/templates.js'

interface Request {
  brief: 'start' | 'review' | 'none'
  autostart: boolean
  repo: string
  number: number
  title: string
  prNumber: number
}

const request = JSON.parse(process.argv[2] ?? '{}') as Request
setOwner({ login: 'ada', name: 'Ada' })
const row = {
  id: `${request.repo}#${request.number}`,
  project: process.cwd(),
  rung: 'story' as const,
  parentId: null,
  title: request.title,
  status: 'ready' as const,
  goal: null,
  blockedBy: [],
  url: `https://github.com/${request.repo}/issues/${request.number}`,
}
const options = request.autostart ? { autostart: true as const } : {}
const brief = request.brief === 'start' ? firstMessage(row, [], [], options) : request.brief === 'review' ? reviewMessage({ ...row, prUrl: `https://github.com/${request.repo}/pull/${request.prNumber}` }) : ''
const rules = Object.fromEntries(ruleFiles().map((name) => [name, renderRule(name, request.autostart)]))
process.stdout.write(JSON.stringify({ brief, rules }))
