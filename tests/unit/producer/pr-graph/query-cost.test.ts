// #206: the GraphQL points a delivery spends. `tests/fixtures/recordings/pr-query-cost.json` holds the `rateLimit.cost`
// GitHub reported for each query (a `rateLimit(dryRun: true)` request, which spends no points), recorded against
// docketship itself; see the `recordedWith` field for the command. The test title carries both counts.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { PR_GRAPH_QUERY, PR_ONE_QUERY } from '../../../../src/producer/pr-graph/query.js';

interface CostRecording {
  recordedWith: string;
  queries: { wholeRepo: { query: string; cost: number }; singlePr: { query: string; cost: number } };
}

const recording = JSON.parse(readFileSync(new URL('../../../fixtures/recordings/pr-query-cost.json', import.meta.url), 'utf8')) as CostRecording;

const { wholeRepo, singlePr } = recording.queries;

describe('GraphQL cost of a delivery refresh', () => {
  it('records both queries as they are shipped', () => {
    expect(recording.queries.wholeRepo.query).toBe(PR_GRAPH_QUERY);
    expect(recording.queries.singlePr.query).toBe(PR_ONE_QUERY);
  });

  // The title carries both counts so a reporter prints them.
  it(`spends fewer points on the single-PR read (${singlePr.cost}) than on the whole-repo read (${wholeRepo.cost})`, () => {
    expect(singlePr.cost).toBeLessThan(wholeRepo.cost);
  });
});
