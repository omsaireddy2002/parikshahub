import { describe, expect, it } from 'vitest';
import { runScenario } from '../src/runner';

/**
 * End-to-end: runs Scenario 1 through the scenario runner against the live
 * platform (payments, allocation, their workers and the gateway simulator,
 * started by `docker compose run --rm tests`).
 */
describe('scenario 1 (end to end, through the scenario runner)', () => {
  it('passes every step and invariant', async () => {
    const result = await runScenario(1, 42);
    const failed = [...result.report.steps, ...result.report.invariants].filter((c) => !c.passed);
    expect(failed).toEqual([]);
  }, 120_000);
});
