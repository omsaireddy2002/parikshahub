import { describe, expect, it } from 'vitest';
import { runScenario } from '../src/runner';

/**
 * End-to-end: Scenario 12 through the scenario runner against the live
 * platform (3,000 candidates). It stops the real scoring and scoring-worker
 * containers through the Docker socket and checks lookups still work.
 */
describe('results scenarios (end to end, through the scenario runner)', () => {
  it('scenario 12 passes every step and invariant', async () => {
    const result = await runScenario(12, 42, { scale: 'small', applicants: 3000 });
    const failed = [...result.report.steps, ...result.report.invariants].filter((c) => !c.passed);
    expect(failed).toEqual([]);
  }, 15 * 60_000);
});
