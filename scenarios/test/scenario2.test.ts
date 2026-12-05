import { describe, expect, it } from 'vitest';
import { runScenario } from '../src/runner';

/** End-to-end: Scenario 2 (small scale) through the scenario runner against the live platform. */
describe('scenario 2 (end to end, through the scenario runner)', () => {
  it('passes every step and invariant', async () => {
    const result = await runScenario(2, 42, { scale: 'small' });
    const failed = [...result.report.steps, ...result.report.invariants].filter((c) => !c.passed);
    expect(failed).toEqual([]);
  }, 300_000);
});
