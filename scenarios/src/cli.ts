#!/usr/bin/env node
import { ALL, SCENARIOS, runScenario } from './runner';

/**
 * Usage:
 *   scenarios run <number|all> [--seed <n>] [--scale small|full] [--applicants N]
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
    if (!command) console.log('\nUsage: scenarios run <number|all> [--seed <n>] [--scale small|full] [--applicants N]');
    return command ? 0 : 1;
  }

  if (command !== 'run') {
    console.error(`unknown command "${command}". Usage: scenarios run <number|all> [--seed <n>] [--scale small|full] [--applicants N]`);
    return 1;
  }

  const seedIndex = rest.indexOf('--seed');
  const seed = seedIndex >= 0 ? Number(rest[seedIndex + 1]) : 1;
  if (!Number.isInteger(seed)) {
    console.error('Usage: scenarios run <number|all> [--seed <n>] [--scale small|full] [--applicants N]');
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

  // "run all": every scenario in ALL, one after another, then a summary table.
  const scenarios = rest[0] === 'all' ? ALL : [Number(rest[0])];
  if (!scenarios.every((n) => Number.isInteger(n) && SCENARIOS[n])) {
    console.error(`unknown scenario "${rest[0]}"; available: ${Object.keys(SCENARIOS).join(', ')}, all`);
    return 1;
  }
  const summary: { scenario: number; passed: boolean; checks: string; seconds: number }[] = [];
  for (const scenario of scenarios) {
    const started = Date.now();
    const result = await runScenario(scenario, seed, { scale, applicants });
    console.log(`\nScenario ${scenario}: ${SCENARIOS[scenario].title}`);
    console.log(`seed=${seed} scale=${scale} run=${result.runId} trace=${result.traceId}`);
    console.log(`(follow this run in the logs: docker compose logs | grep ${result.traceId})`);
    result.report.print();
    const all = [...result.report.steps, ...result.report.invariants];
    summary.push({ scenario, passed: result.report.passed, checks: `${all.filter((c) => c.passed).length}/${all.length}`, seconds: Math.round((Date.now() - started) / 1000) });
  }
  if (scenarios.length > 1) {
    console.log('\nSummary');
    for (const s of summary) console.log(`  ${s.passed ? 'PASS' : 'FAIL'}  scenario ${String(s.scenario).padEnd(3)} ${s.checks.padStart(7)} checks  ${s.seconds}s`);
  }
  return summary.every((s) => s.passed) ? 0 : 1;
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  },
);
