import { randomUUID } from 'node:crypto';
import { Client, endpointsFromEnv, type Endpoints } from './client';
import { checkInvariants } from './invariants';
import { Rng } from './random';
import { Report } from './report';
import * as scenario1 from './scenarios/scenario1';
import * as scenario2 from './scenarios/scenario2';
import * as scenario3 from './scenarios/scenario3';
import * as scenario4 from './scenarios/scenario4';
import * as scenario5 from './scenarios/scenario5';
import * as scenario6 from './scenarios/scenario6';
import * as scenario7 from './scenarios/scenario7';
import * as scenario9 from './scenarios/scenario9';
import * as scenario10 from './scenarios/scenario10';
import * as scenario11 from './scenarios/scenario11';
import * as scenario12 from './scenarios/scenario12';
import * as scenario13 from './scenarios/scenario13';
import * as scenario14 from './scenarios/scenario14';
import * as scenario16 from './scenarios/scenario16';

export interface RunOptions {
  /** 'small' (default) for quick runs and tests; 'full' for the brief's 9 lakh applicants. */
  scale: 'small' | 'full';
  /** Override the number of generated applicants (e.g. a smaller run in the end-to-end tests). */
  applicants?: number;
}

export interface ScenarioContext {
  client: Client;
  rng: Rng;
  report: Report;
  runId: string;
  seed: number;
  options: RunOptions;
}

interface Scenario {
  title: string;
  run(ctx: ScenarioContext): Promise<void>;
}

/** What `run all` runs: the minimum level (1, 2, 4, 7, 10) plus every other scenario built. */
export const ALL = [1, 2, 3, 4, 5, 6, 7, 9, 10, 11, 12, 13, 14, 16];

/** Scenario number (as in the brief) -> implementation. */
export const SCENARIOS: Record<number, Scenario> = {
  1: scenario1,
  2: scenario2,
  3: scenario3,
  4: scenario4,
  5: scenario5,
  6: scenario6,
  7: scenario7,
  9: scenario9,
  10: scenario10,
  11: scenario11,
  12: scenario12,
  13: scenario13,
  14: scenario14,
  16: scenario16,
};

export interface RunResult {
  scenario: number;
  seed: number;
  runId: string;
  traceId: string;
  report: Report;
}

/**
 * Run one scenario end to end against the running system, then check every
 * invariant.
 *
 * Repeatable from a seed: the seed fixes the generated applicants and every
 * random choice. A fresh runId keeps the run's records apart from earlier
 * runs against the same system (it is part of each idempotency key), so the
 * same seed can be run again and again.
 */
export async function runScenario(
  scenario: number,
  seed: number,
  options: RunOptions = { scale: 'small' },
  urls: Endpoints = endpointsFromEnv(),
): Promise<RunResult> {
  const impl = SCENARIOS[scenario];
  if (!impl) throw new Error(`unknown scenario ${scenario}; available: ${Object.keys(SCENARIOS).join(', ')}`);

  const runId = `s${scenario}-seed${seed}-${randomUUID().slice(0, 8)}`;
  const traceId = `scenario-${runId}`;
  const client = new Client(urls, traceId);
  const report = new Report();

  // Start from a known state: real time, no injected faults.
  await client.resetClock();
  await client.setGatewayFaults({});
  try {
    await impl.run({ client, rng: new Rng(seed), report, runId, seed, options });
  } catch (err) {
    report.step('scenario ran to completion', false, (err as Error).message);
  } finally {
    await client.setGatewayFaults({}).catch(() => undefined);
    await client.resetClock().catch(() => undefined);
  }
  await checkInvariants(client, report);
  return { scenario, seed, runId, traceId, report };
}
