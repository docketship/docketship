// docketship#3454: a brief's Recommendation opens with one option's label word for word, and that option's label ends `(Recommended)`.
// `checkBrief` is what `docketship brief post` runs before it stores a block; the backfill (`docketship brief rewrite`) runs the same rules on the briefs already posted.
import { describe, expect, it } from 'vitest'
import { checkBrief } from '../../src/core/brief-check.js'

const block = (recommendation: string, options: string): string =>
  ['## For the owner', '', '- What: PR 1577 raises dev\'s bot task from 1024 MiB to 2048 MiB.', '- Why owner: the PR touches `infra/**`.', '- Evidence: CI green at 61d59785.', `- Recommendation: ${recommendation}`, `- Options: ${options}`].join('\n')

// PR acme/app#1577, 2026-11-13: the card recommended "Mark reviewed" while its options were Ready / Needs a fix / Blocked.
const PR_1577_OPTIONS = 'Ready: Ada marks it reviewed and merges. Needs a fix: name it; Claude does not see one. Blocked: only if Ada wants the health check proven first.'
const PR_1577_RECOMMENDATION = 'Mark reviewed. The diff is 9 lines of config plus a test, dev only.'

describe('brief check: the Recommendation names one option', () => {
  it('fails PR 1577\'s brief, whose Recommendation matches no option, naming "recommendation names no option"', () => {
    const problems = checkBrief(block(PR_1577_RECOMMENDATION, `- ${PR_1577_OPTIONS.replace(/ (Needs a fix|Blocked):/g, ' - $1:')}`))
    expect(problems.join('\n')).toContain('recommendation names no option')
  })

  it('passes once the options read `Mark reviewed (Recommended): …`', () => {
    const options = '- Mark reviewed (Recommended): Ada marks it reviewed and merges. - Needs a fix: name it; Claude does not see one. - Blocked: only if Ada wants the health check proven first.'
    expect(checkBrief(block(PR_1577_RECOMMENDATION, options))).toEqual([])
  })

  it('fails Options with no (Recommended) marker even when a label matches the Recommendation', () => {
    const problems = checkBrief(block('Merge. CI is green.', '- Merge: the thread merges. - Hold: the PR waits.'))
    expect(problems.join('\n')).toContain('recommendation names no option')
  })

  it('fails a marked option the Recommendation does not open with, naming both', () => {
    const problems = checkBrief(block('Mark reviewed. It is nine lines.', '- Ready (Recommended): Ada merges. - Blocked: the PR waits.'))
    expect(problems.join('\n')).toMatch(/opens with "Mark reviewed\.?" but the option marked \(Recommended\) is "Ready"/)
  })

  it('fails docketship#3249\'s Options, written as `Label (description). Label (description).`, naming "fewer than 2 options"', () => {
    const options = 'Close the epic (Ada closes it on GitHub). Leave it open (Ada names the gap, and Claude files a story under it).'
    const problems = checkBrief(block('Close the epic, because both items hold.', options))
    expect(problems.join('\n')).toContain('fewer than 2 options')
  })

  it('reads a docketship:questions comment instead of the prose Options', () => {
    const questions = [{ question: 'Merge PR 12?', header: 'Merge', multiSelect: false, options: [{ label: 'Merge it (Recommended)', description: 'The thread merges.' }, { label: 'Hold it', description: 'The PR waits.' }] }]
    const withComment = `${block('Merge it. CI is green.', '- Merge it (Recommended): the thread merges. - Hold it: the PR waits.')}\n<!-- docketship:questions ${JSON.stringify(questions)} -->`
    expect(checkBrief(withComment)).toEqual([])
    const unmarked = [{ ...questions[0]!, options: [{ label: 'Merge it', description: 'The thread merges.' }, { label: 'Hold it', description: 'The PR waits.' }] }]
    const bad = `${block('Merge it. CI is green.', '- Merge it: the thread merges. - Hold it: the PR waits.')}\n<!-- docketship:questions ${JSON.stringify(unmarked)} -->`
    expect(checkBrief(bad).join('\n')).toContain('recommendation names no option')
  })
})

// The owner, 2026-11-23: a Run block reached a card with no `cd`, so the paste block did not say where to run from.
describe('brief check: the Run block starts with cd', () => {
  const withRun = (fence: string[]): string =>
    `${block('Run it. The preview is read.', '- Run it (Recommended): Ada runs the step. - Not now: nothing changes.')}\n- Run:\n  - When: \`now\`\n  - Where: Beta\n  - Changes: read-only\n  \`\`\`bash\n${fence.map((l) => `  ${l}`).join('\n')}\n  \`\`\``

  it('fails a Run block whose first command is not cd, naming the rule', () => {
    const problems = checkBrief(withRun(['pulumi up --stack prod']))
    expect(problems).toHaveLength(1)
    expect(problems[0]).toContain('start the block with a `cd` line')
  })

  it('passes a Run block that starts with cd ~', () => {
    expect(checkBrief(withRun(['cd ~', 'aws sts get-caller-identity']))).toEqual([])
  })

  it('passes a Run block whose first line is a # comment and second is an absolute cd', () => {
    expect(checkBrief(withRun(['# apply prod', 'cd ~/work/platform/infra/platform', 'pulumi up --stack prod']))).toEqual([])
  })

  it.each(['cd infra/platform', 'cd -', 'cd ../platform', 'cd "$base/wt"'])('fails a Run block that starts with the relative `%s`', (line) => {
    const problems = checkBrief(withRun([line, 'pulumi up --stack prod']))
    expect(problems).toHaveLength(1)
    expect(problems[0]).toContain(`\`${line}\``)
    expect(problems[0]).toContain('absolute path')
  })

  it.each(['cd /srv/work/platform', 'cd "$HOME/work/platform"', 'cd ~'])('passes a Run block that starts with `%s`', (line) => {
    expect(checkBrief(withRun([line, 'pulumi up --stack prod']))).toEqual([])
  })

  it('ignores a shell fence in Evidence when the brief has no Run part', () => {
    const evidence = `${block('Run it. The preview is read.', '- Run it (Recommended): Ada runs it. - Not now: nothing changes.')}\n  \`\`\`bash\n  gh pr view 3\n  \`\`\``
    expect(checkBrief(evidence)).toEqual([])
  })

  it('reads only the Run part when Evidence also holds a shell fence', () => {
    const base = `## For the owner\n\n- What: PR 1577 raises dev's bot task from 1024 MiB to 2048 MiB.\n- Why owner: the PR touches \`infra/**\`.\n- Evidence: CI green.\n  \`\`\`bash\n  gh pr view 3\n  \`\`\`\n- Recommendation: Run it. The preview is read.\n- Options: - Run it (Recommended): Ada runs the step. - Not now: nothing changes.\n- Run:\n  - When: \`now\`\n  \`\`\`bash\n  cd ~\n  aws sts get-caller-identity\n  \`\`\``
    expect(checkBrief(base)).toEqual([])
  })

  it('ignores a brief with no Run', () => {
    expect(checkBrief(block('Run it. The preview is read.', '- Run it (Recommended): Ada runs it. - Not now: nothing changes.'))).toEqual([])
  })
})
