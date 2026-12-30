// The owner, 2026-11-13: a brief's `- Run:` part (or a fenced shell block) becomes the card's paste block.
// The briefs below are shaped like the live cards of 2026-11-13 (AcmeAI/prediction#1353, #1733, #2002) with the command block the contract now asks for.
import { describe, expect, it } from 'vitest'
import { newestBrief, parseBriefComment, parseOwnerBrief } from '../../src/core/brief.js'
import { decisionFor } from '../../src/core/decision.js'
import { parseOwnerRun, withAbsoluteCd, withAbsoluteCdBlock, withAbsoluteCdDecision } from '../../src/core/owner-run.js'
import { buildPageRows } from '../../packages/hub/src/rows/page-rows.js'
import { issueFacts, rowFeed } from '../helpers/row-feed.js'

const fence = '```'
const BRIEF_1353 = `## For the owner
- What: Apply prod's Pulumi stack, whose preview creates 72 resources, so the next prod deploy passes its DescribeServices step.
- Why owner: the apply changes prod IAM, backup retention, CloudFront and ECS in account 111637869591.
- Evidence: \`pulumi preview --stack prod\` on 2026-11-12 reports 72 to create, 7 to update, 1 task definition replaced.
- Recommendation: Apply the whole stack (Recommended): the policy cannot ship alone.
- Options: Apply the whole stack (Recommended): the owner runs the commands below. Split the policy: Claude opens a PR.
- Run:
  - When: now
  - Where: Beta, in \`infra/platform\`, AWS profile \`acme-prod\`, stack \`prod\`
  - Changes: 72 resources created, 7 updated (backup retention 7 to 35, CloudFront response-headers policy), 1 task definition replaced
  - Paste back: the last 30 lines of \`pulumi up\`
  ${fence}bash
  cd infra/platform
  AWS_PROFILE=acme-prod pulumi up --stack prod

  pulumi stack output --stack prod
  ${fence}
`

describe('parseOwnerRun', () => {
  it('reads commands, where, when, changes and paste back from a Run part with a fenced block', () => {
    expect(parseOwnerRun(BRIEF_1353)).toEqual({
      commands: ['cd infra/platform', 'AWS_PROFILE=acme-prod pulumi up --stack prod', 'pulumi stack output --stack prod'],
      where: 'Beta, in infra/platform, AWS profile acme-prod, stack prod',
      when: 'now',
      changes: '72 resources created, 7 updated (backup retention 7 to 35, CloudFront response-headers policy), 1 task definition replaced',
      pasteBack: 'the last 30 lines of pulumi up',
    })
  })

  it('reads a one-line Run part and leaves the other fields null', () => {
    const run = parseOwnerRun('## For the owner\n- What: Add the DNS record.\n- Run: `aws route53 change-resource-record-sets --hosted-zone-id Z1 --change-batch file://change.json`\n')
    expect(run).toEqual({ commands: ['aws route53 change-resource-record-sets --hosted-zone-id Z1 --change-batch file://change.json'], where: null, when: null, changes: null, pasteBack: null })
  })

  it('reads a Steps part and an after-merge When over several lines', () => {
    const run = parseOwnerRun(`- Steps:\n  - When: after #1736 merges\n    into develop\n  ${fence}sh\n  pnpm migrate:prod\n  ${fence}\n`)
    expect(run?.commands).toEqual(['pnpm migrate:prod'])
    expect(run?.when).toBe('after #1736 merges into develop')
  })

  it('takes a shell-language fence outside a Run part, and ignores an unlabelled fence (CI output) there', () => {
    expect(parseOwnerRun(`- Evidence: CI output:\n${fence}\n17 passed, 0 failed\n${fence}\n`)).toBeNull()
    expect(parseOwnerRun(`- Options: run it.\n${fence}bash\npulumi up --stack main\n${fence}\n`)?.commands).toEqual(['pulumi up --stack main'])
  })

  it('returns null for the prose briefs live on 2026-11-13, which name `pulumi up` but give no command block', () => {
    // AcmeAI/prediction#2002: "Merging does not change prod until the owner runs `pulumi up` on acme-prod."
    const prose = `## For the owner\n- What: Merge a read-only IAM grant so the prod deploy can ask ECS whether the optional releases services exist.\n- Why owner: \`infra/platform/targeted-apply.ts\` is an IAM policy file, a hold path. Merging does not change prod until the owner runs \`pulumi up\` on acme-prod, which needs #1736 merged first.\n- Evidence: CI green.\n- Recommendation: Yes, merge PR #2002 once CI is green.\n- Options: Yes, merge PR #2002 (Recommended): the grant lands on develop. No, hold the merge: the PR stays open.\n`
    expect(parseOwnerRun(prose)).toBeNull()
  })
})

// docketship#5555: a step taken in a browser has no command, so its brief lists numbered steps; the card dropped the whole part.
describe('parseOwnerRun on numbered steps', () => {
  const STEPS = `- Run:
  - When: \`now\`.
  - Where: a browser at \`https://app.example.com/users\`, signed in as the dev admin.
  - Changes: creates one invited user on dev; nothing else.
  - Paste back: the invite link the form shows (it holds the one-time token), through a secret card, not chat.
  1. Open the Users page and click the invite button.
  2. Email \`probe@example.com\`, name \`Dev probe\`.
     Leave the other fields at their defaults.
  3. Submit and copy the invite link.
`
  it('reads the steps in order, with a wrapped line joined to its step', () => {
    expect(parseOwnerRun(STEPS)).toEqual({
      commands: [],
      steps: ['Open the Users page and click the invite button.', 'Email `probe@example.com`, name `Dev probe`. Leave the other fields at their defaults.', 'Submit and copy the invite link.'],
      when: 'now.',
      where: 'a browser at https://app.example.com/users, signed in as the dev admin.',
      changes: 'creates one invited user on dev; nothing else.',
      pasteBack: 'the invite link the form shows (it holds the one-time token), through a secret card, not chat.',
    })
  })

  it('keeps the fenced commands alone when a Run part has both', () => {
    expect(parseOwnerRun(`- Run:\n  1. Read the plan.\n  ${fence}bash\n  cd ~\n  ${fence}\n`)).toEqual({ commands: ['cd ~'], where: null, when: null, changes: null, pasteBack: null })
  })

  it('takes no numbered list outside a Run part', () => {
    expect(parseOwnerRun('- Options:\n  1. Merge it.\n  2. Close it.\n')).toBeNull()
  })
})

describe('a brief with a Run part', () => {
  it('keeps the Run lines and the fenced commands out of the five parts', () => {
    const parts = parseOwnerBrief(BRIEF_1353)
    expect(parts?.options).toBe('Apply the whole stack (Recommended): the owner runs the commands below. Split the policy: Claude opens a PR.')
    expect(Object.values(parts ?? {}).join(' ')).not.toMatch(/AWS_PROFILE|Paste back|Beta/)
  })

  it('carries ownerRun on the parsed comment, and none on a brief without commands', () => {
    const comment = `<!-- docketship:brief {"head":"6bb6a3f9"} -->\n${BRIEF_1353}`
    expect(parseBriefComment(comment)?.ownerRun?.commands).toHaveLength(3)
    expect(newestBrief(['<!-- docketship:brief {} -->\n## For the owner\n- What: Merge it.\n'])?.ownerRun).toBeUndefined()
  })
})

describe('decisionFor with an owner-run brief', () => {
  const state = { kind: 'idle', facts: { kind: 'needs-owner', need: 'answer', detail: 'x' }, t3: 'ok' } as unknown as Parameters<typeof decisionFor>[0]
  const presentation = { section: 'needs-you', need: 'answer', label: 'Apply prod', actions: [{ op: 'answer' }], primary: 'answer' } as unknown as Parameters<typeof decisionFor>[1]
  const brief = parseBriefComment(`<!-- docketship:brief {} -->\n${BRIEF_1353}`)

  it('puts the step on the decision', () => {
    expect(decisionFor(state, presentation, { brief }).ownerRun?.commands).toHaveLength(3)
  })

  it('leaves it off when a Run comment already carries the step', () => {
    const run = { step: { when: { kind: 'now', sha: 'abcd1234' }, where: { machine: 'Beta', repo: 'a/b', ref: 'abcd1234', dir: '.' }, command: 'pulumi up', changes: 'x' }, prState: null } as never
    expect(decisionFor(state, presentation, { brief, run }).ownerRun).toBeUndefined()
  })
})

describe('withAbsoluteCd: Hands-on commands always start with a full-path cd', () => {
  const ROOT = '/work/widgets'

  it('resolves a relative cd directory against the repo checkout root', () => {
    expect(withAbsoluteCd(['cd infra/shared', 'pnpm install --frozen-lockfile'], ROOT)).toEqual([
      'cd /work/widgets/infra/shared',
      'pnpm install --frozen-lockfile',
    ])
    expect(withAbsoluteCd(['cd ./scripts/buildspec && npm ci'], ROOT)).toEqual([
      'cd /work/widgets/scripts/buildspec && npm ci',
    ])
  })

  it('resolves relative cd && prefixes on every command entry while keeping sequential standalone cd lines intact', () => {
    expect(withAbsoluteCd(['cd infra/shared && aws s3 ls', 'cd infra/shared && aws ec2 describe-instances'], ROOT)).toEqual([
      'cd /work/widgets/infra/shared && aws s3 ls',
      'cd /work/widgets/infra/shared && aws ec2 describe-instances',
    ])
    expect(withAbsoluteCd(['cd /work/widgets/infra', './select-backend.sh', 'cd pgstream', 'pulumi up'], ROOT)).toEqual([
      'cd /work/widgets/infra',
      './select-backend.sh',
      'cd pgstream',
      'pulumi up',
    ])
  })

  it('prepends cd <project> when commands have no leading cd', () => {
    expect(withAbsoluteCd(['# Apply stack', 'AWS_PROFILE=acme-prod pulumi up --stack prod'], ROOT)).toEqual([
      '# Apply stack',
      'cd /work/widgets',
      'AWS_PROFILE=acme-prod pulumi up --stack prod',
    ])
  })

  it('leaves already-absolute cd, cd ~, ssh and subshell blocks unchanged, and quotes paths with spaces', () => {
    expect(withAbsoluteCd(['cd /work/other/dir', 'pulumi up'], ROOT)).toEqual(['cd /work/other/dir', 'pulumi up'])
    expect(withAbsoluteCd(['cd ~', 'ls'], ROOT)).toEqual(['cd ~', 'ls'])
    expect(withAbsoluteCd(['ssh prod-host "uptime"'], ROOT)).toEqual(['ssh prod-host "uptime"'])
    expect(withAbsoluteCd(['(set -e; ls)'], ROOT)).toEqual(['(set -e; ls)'])
    expect(withAbsoluteCd(['cd infra/shared', 'pulumi up'], '/work/My Repos/widgets')).toEqual([
      "cd '/work/My Repos/widgets/infra/shared'",
      'pulumi up',
    ])
  })

  it('normalizes multi-line command blocks and buildPageRows ownerRun commands from row.project', () => {
    expect(withAbsoluteCdBlock('cd infra/platform\npulumi up', ROOT)).toBe('cd /work/widgets/infra/platform\npulumi up')
    const brief = parseBriefComment(`<!-- docketship:brief {} -->\n${BRIEF_1353}`)
    const d = withAbsoluteCdDecision(decisionFor(
      { kind: 'idle', facts: { kind: 'needs-owner', need: 'answer', detail: 'x' }, t3: 'ok' } as never,
      { section: 'needs-you', need: 'answer', label: 'Apply prod', actions: [{ op: 'answer' }], primary: 'answer' } as never,
      { brief },
    ), ROOT)
    expect(d.ownerRun?.commands[0]).toBe('cd /work/widgets/infra/platform')

    const story = issueFacts('acme/widgets', 3622, { labels: ['needs-decision'], parked: ['Run pulumi up?'], brief })
    const feed = rowFeed({ issues: [story] })
    const sources = feed.pageRows.sources()
    if (sources === null) throw new Error('no sources')
    const rows = buildPageRows({
      rows: feed.pageRows.rows(),
      github: sources.github,
      project: () => ROOT,
      threadUrlFor: () => null,
      laggingRepos: new Set(),
      now: sources.at,
    })
    const row = rows.find((r) => r.key === 'story:acme/widgets#3622')
    expect(row?.presentation.decision?.ownerRun?.commands[0]).toBe('cd /work/widgets/infra/platform')
  })
})

// docketship#419: a brief that writes `cd <repo root>` or `cd <path-to-repo-checkout>` gets the absolute checkout path; the placeholder never reaches the owner's shell.
describe('withAbsoluteCd: placeholder cd targets (docketship#419)', () => {
  const ROOT = '/work/widgets'

  it('replaces <repo root> and <path-to-...> with the checkout path, with no quoting around the angle brackets', () => {
    expect(withAbsoluteCd(['cd <repo root>', 'pnpm install'], ROOT)).toEqual(['cd /work/widgets', 'pnpm install'])
    expect(withAbsoluteCd(['cd <path-to-repo-checkout> && pnpm install'], ROOT)).toEqual(['cd /work/widgets && pnpm install'])
    expect(withAbsoluteCd(['cd <repo root>/infra/platform', 'pulumi up'], ROOT)).toEqual(['cd /work/widgets/infra/platform', 'pulumi up'])
    expect(withAbsoluteCd(['cd "<repo root>"', 'ls'], ROOT)).toEqual(['cd /work/widgets', 'ls'])
  })

  it('quotes a checkout path that holds a space and leaves no placeholder behind', () => {
    expect(withAbsoluteCd(['cd <repo root>', 'ls'], '/work/My Repos/widgets')).toEqual(["cd '/work/My Repos/widgets'", 'ls'])
  })

  it('resolves a standalone placeholder cd that sits after the first command', () => {
    expect(withAbsoluteCd(['cd /work/widgets/infra', './select.sh', 'cd <repo root>', 'pnpm check'], ROOT)).toEqual(['cd /work/widgets/infra', './select.sh', 'cd /work/widgets', 'pnpm check'])
  })

  it('leaves a placeholder that names something other than the checkout as written, never prefixing the root onto it', () => {
    expect(withAbsoluteCd(['cd <bucket name>', 'ls'], ROOT)).toEqual(['cd <bucket name>', 'ls'])
  })

  it('resolves a placeholder cd inside a multi-line block', () => {
    expect(withAbsoluteCdBlock('cd <repo root>\npnpm check', ROOT)).toBe('cd /work/widgets\npnpm check')
  })
})

describe('docketship markers in an owner run (docketship#419)', () => {
  const MARK = '<!-- docketship:questions [{"question":"Which?","options":["a","b"]}] -->'

  it('parseOwnerRun drops a docketship comment from steps, commands and fields', () => {
    const block = `- Run:\n  - Where: the build box ${MARK}\n  1. Open the console. ${MARK}\n  2. Press deploy.\n`
    const run = parseOwnerRun(block)
    expect(run?.steps).toEqual(['Open the console.', 'Press deploy.'])
    expect(run?.where).toBe('the build box')
    const withCmd = parseOwnerRun(`- Run: \`pnpm sync\` ${MARK}\n`)
    expect(withCmd?.commands).toEqual(['pnpm sync'])
  })

  it('withAbsoluteCdDecision strips a marker that a stored ownerRun already carries', () => {
    const d = withAbsoluteCdDecision({
      question: 'Q?', why: 'w', options: [],
      ownerRun: { commands: ['cd <repo root>', `pnpm sync ${MARK}`], steps: [`Open the page ${MARK}`], where: `box ${MARK}`, when: null, changes: null, pasteBack: null },
    } as never, '/work/widgets')
    expect(d.ownerRun?.commands).toEqual(['cd /work/widgets', 'pnpm sync'])
    expect(d.ownerRun?.steps).toEqual(['Open the page'])
    expect(d.ownerRun?.where).toBe('box')
  })

  it('buildPageRows strips a docketship comment from the card label', () => {
    const story = issueFacts('acme/widgets', 3623, { labels: ['needs-decision'], parked: [`Run pulumi up? ${MARK}`] })
    const feed = rowFeed({ issues: [story] })
    const sources = feed.pageRows.sources()
    if (sources === null) throw new Error('no sources')
    const rows = buildPageRows({ rows: feed.pageRows.rows(), github: sources.github, project: () => '/work/widgets', threadUrlFor: () => null, laggingRepos: new Set(), now: sources.at })
    const row = rows.find((r) => r.key === 'story:acme/widgets#3623')
    expect(row).toBeDefined()
    expect(row?.presentation.label).not.toContain('docketship:')
    expect(row?.presentation.decision?.question ?? '').not.toContain('docketship:')
  })
})
