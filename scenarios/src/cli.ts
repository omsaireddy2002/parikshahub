#!/usr/bin/env node
import { SCENARIOS, runScenario } from './runner';

/**
 * Usage:
 *   scenarios run <number> [--seed <n>] [--scale small|full] [--applicants N]
 *   scenarios list
 *
 * In Docker:  docker compose run --rm scenarios run 1 --seed 42
 * Exit code is 0 when every step and invariant passed, 1 otherwise.
 */
async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;

  if (command === 'list' || !command) {
    console.log('Available scenarios:');
    for (const [n, s] of Object.entries(SCENARIOS)) console.log(`  ${n}  ${s.title}`);
    if (!command) console.log('\nUsage: scenarios run <number> [--seed <n>] [--scale small|full] [--applicants N]');
    return command ? 0 : 1;
  }

  if (command !== 'run') {
    console.error(`unknown command "${command}". Usage: scenarios run <number> [--seed <n>] [--scale small|full] [--applicants N]`);
    return 1;
  }

  const scenario = Number(rest[0]);
  const seedIndex = rest.indexOf('--seed');
  const seed = seedIndex >= 0 ? Number(rest[seedIndex + 1]) : 1;
  if (!Number.isInteger(scenario) || !Number.isInteger(seed)) {
    console.error('Usage: scenarios run <number> [--seed <n>] [--scale small|full] [--applicants N]');
    return 1;
  }

  const scaleIndex = rest.indexOf('--scale');
  const scale = scaleIndex >= 0 ? rest[scaleIndex + 1] : 'small';
  if (scale !== 'small' && scale !== 'full') {
    console.error('--scale must be small or full');
    return 1;
  }

  const applicantsIndex = rest.indexOf('--applicants');
  const applicants = applicantsIndex >= 0 ? Number(rest[applicantsIndex + 1]) : undefined;
  if (applicants !== undefined && (!Number.isInteger(applicants) || applicants < 1)) {
    console.error('--applicants must be a positive integer');
    return 1;
  }

  const result = await runScenario(scenario, seed, { scale, applicants });
  console.log(`Scenario ${scenario}: ${SCENARIOS[scenario].title}`);
  console.log(`seed=${seed} scale=${scale} run=${result.runId} trace=${result.traceId}`);
  console.log(`(follow this run in the logs: docker compose logs | grep ${result.traceId})`);
  result.report.print();
  return result.report.passed ? 0 : 1;
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  },
);
