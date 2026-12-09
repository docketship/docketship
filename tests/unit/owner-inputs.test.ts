import { describe, expect, it } from 'vitest'
import { parseOwnerInputs } from '../../src/core/owner-inputs.js'

describe('parseOwnerInputs (docketship#3838)', () => {
  it('reads top-level bullets with a nested fenced command, stopping at the next section', () => {
    const body = '## Owner inputs\n- KEY: a secret\n- Apply:\n  ```sh\n  pulumi up\n  ```\n\n## Won\'t\n- other\n'
    expect(parseOwnerInputs(body)).toEqual([{ text: 'KEY: a secret', answered: false }, { text: 'Apply:', command: 'pulumi up', answered: false }])
  })
  it('marks an input answered by an Answer child, an ## Answers line or an **Answer:** comment', () => {
    const body = '## Owner inputs\n- A: one\n  - Answer: done\n- B: two\n- C: three\n\n## Answers\n- B: given\n'
    expect(parseOwnerInputs(body, ['**Answer:** C supplied']).map((i) => i.answered)).toEqual([true, true, true])
  })
  it('returns nothing for a body with no section', () => {
    expect(parseOwnerInputs('## Done when\n- x')).toEqual([])
  })
})
