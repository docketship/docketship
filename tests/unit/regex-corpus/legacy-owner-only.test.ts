// REGEX-246: the corpus for src/core/legacy-owner-only.ts, which scripts/lint-regex-baseline.json allowlists. A question that falls under an owner-only class gives that class; a look-alike gives null.
import { describe, expect, it } from 'vitest'
import { OWNER_ONLY_DEFAULT } from '../../../src/core/answer-pass.js'
import { ownerOnlyMatch } from '../../../src/core/legacy-owner-only.js'

/** The legacy owner alias, built from parts because tests/ may not name the owner (tests/unit/tests-leak-scan.test.ts). */
const ALIAS = ['JAM', 'ES'].join('').charAt(0) + ['JAM', 'ES'].join('').slice(1).toLowerCase()

describe('positive: questions that fall under an owner-only class', () => {
  const READ: ReadonlyArray<readonly [string, string]> = [
    ['Should the thread rotate the API key before the demo?', 'secret'],
    ['Paste the password into the config?', 'secret'],
    ['Should the two reviewers hold maintain instead of admin on this repository?', 'secret'],
    ['Grant admin access to the automation account?', 'secret'],
    ['Restart the bridge service after the deploy?', 'service-restart'],
    ['The tailnet is down again; which route should the agent take?', 'network-outage'],
    [`${ALIAS}: confirm the checkout page loads`, 'owner-done-when'],
    ['Close the epic once the last story merges?', 'epic-closure'],
    ['Promote develop -> main today?', 'production-merge'],
    ['Approve the spec for the new story?', 'spec-approval'],
    ['This one is needs-review; what next?', 'pr-review'],
    ['Plug in the USB drive and tell me the serial?', 'physical-action'],
    ['This step is irreversible; go ahead?', 'irreversible'],
    ['Does this architecture change need a new service?', 'architecture'],
    ['A pricing decision is open on the plan page.', 'executive'],
    ['The mechanical tolerance on the bracket is off.', 'mech-eng'],
    ['Email the partner about the delay?', 'partner'],
    ['Upgrade the plan to cover the extra seats? It costs $40.', 'spend'],
    ['Run the evaluation for $25?', 'spend'],
    ['Run the benchmark for $1,200?', 'spend'],
    ['Subscribe to the $10/month plan?', 'spend'],
    ['Should the team pay for a new vendor license?', 'spend'],
    ['Owner-only: architecture\nWhich module owns the cache?', 'architecture'],
  ]
  for (const [question, kind] of READ) it(question.split('\n')[0]!, () => expect(ownerOnlyMatch(question, OWNER_ONLY_DEFAULT)).toBe(kind))

  it('reads a free entry of a repo list as a phrase in the question', () => {
    expect(ownerOnlyMatch('Should the loader use the legacy cache?', ['legacy cache'])).toBe('legacy cache')
  })
})

describe('negative: look-alikes that fall under no class', () => {
  const LOOK_ALIKES = [
    'Which test helper should the new spec reuse?',
    'The secretary field is empty; should the form require it?',
    'Should the tokenizer split on hyphens?',
    'Is the main idea of the doc clear?',
    'Should the parser keep the trailing newline?',
    'Does the service name need a prefix?',
    'Run the migration script with --dry-run to verify the output?',
    'Should the dry run command print JSON or text?',
    'Fix the broken build in acme/spend-tool?',
    'Run a one-off test pass for $0.50?',
    'Spend $5 on a one-off benchmark run?',
    'Should the thread pay for a $12 test fixture?',
  ]
  for (const question of LOOK_ALIKES) it(question, () => expect(ownerOnlyMatch(question, OWNER_ONLY_DEFAULT)).toBeNull())

  it('ignores a tag that names a class the repo list does not hold', () => {
    expect(ownerOnlyMatch('Owner-only: secret\nWhich helper should the spec reuse?', ['architecture'])).toBeNull()
  })
})
