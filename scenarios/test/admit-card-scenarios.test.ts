import { describe, expect, it } from 'vitest';
import { runScenario } from '../src/runner';

/**
 * End-to-end: Scenarios 4, 5 and 6 through the scenario runner against the
 * live platform, with 3,000 applicants each so the suite stays a few minutes
 * long. (The CLI default is 20,000; --scale full is 9 lakh.) Scenario 4 kills
 * a real admit-card worker container through the Docker socket.
 */
describe('admit card scenarios (end to end, through the scenario runner)', () => {
  for (const scenario of [4, 5, 6]) {
    it(`scenario ${scenario} passes every step and invariant`, async () => {
      const result = await runScenario(scenario, 42, { scale: 'small', applicants: 3000 });
      const failed = [...result.report.steps, ...result.report.invariants].filter((c) => !c.passed);
      expect(failed).toEqual([]);
    }, 15 * 60_000);
  }
});
