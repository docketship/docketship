// docketship#2610: sample `GET /api/doctor` body for the heal indicator's tests and its PR screenshots. Invented data; no real thread or record.
export const healFixture = {
  asOf: '2026-11-09T12:00:00.000Z',
  heal: {
    windowDays: 7,
    byInvariant: { 'record-not-final': 3, 'issue-stale': 4 },
    entries: [
      {
        invariant: 'record-not-final',
        subject: 'record:hub:7f3a',
        repair: 'Wrote the final status with the record',
        key: 'settle-on-done:dropped',
        reversal: 'Mark the record pending again in the shared automation set',
        story: 'https://github.com/docketship/docketship/issues/2701',
        at: '2026-11-09T11:40:00.000Z',
      },
      {
        invariant: 'issue-stale',
        subject: 'story:docketship/docketship#2380',
        repair: 'Marked the issue row "possibly done or obsolete"',
        key: 'PR #2688',
        reversal: 'No GitHub change; the note clears when the issue closes',
        story: null,
        at: '2026-11-09T10:15:00.000Z',
      },
      {
        invariant: 'issue-stale',
        subject: 'story:docketship/docketship#2402',
        repair: 'Marked the issue row "possibly done or obsolete"',
        key: 'PR #2688',
        reversal: 'No GitHub change; the note clears when the issue closes',
        story: null,
        at: '2026-11-09T10:15:00.000Z',
      },
    ],
  },
}
