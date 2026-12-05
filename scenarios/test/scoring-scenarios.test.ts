import { describe, expect, it } from 'vitest';
import { runScenario } from '../src/runner';

/**
 * End-to-end: Scenarios 7, 10 and 11 through the scenario runner against the
 * live platform, 3,000 sheets each (the CLI default is 20,000). Scenario 11
 * kills a real scoring-worker container through the Docker socket.
 */
describe('scoring scenarios (end to end, through the scenario runner)', () => {
  for (const scenario of [7, 10, 11]) {
    it(`scenario ${scenario} passes every step and invariant`, async () => {
      const result = await runScenario(scenario, 42, { scale: 'small', applicants: 3000 });
      const failed = [...result.report.steps, ...result.report.invariants].filter((c) => !c.passed);
      expect(failed).toEqual([]);
    }, 15 * 60_000);
  }
});
