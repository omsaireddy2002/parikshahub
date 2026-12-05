export interface Check {
  name: string;
  passed: boolean;
  detail?: unknown;
}

/** Collects PASS/FAIL results for a scenario's steps and for the invariants. */
export class Report {
  readonly steps: Check[] = [];
  readonly invariants: Check[] = [];

  step(name: string, passed: boolean, detail?: unknown): boolean {
    this.steps.push({ name, passed, detail: passed ? undefined : detail });
    return passed;
  }

  invariant(name: string, passed: boolean, detail?: unknown): void {
    this.invariants.push({ name, passed, detail: passed ? undefined : detail });
  }

  get passed(): boolean {
    return [...this.steps, ...this.invariants].every((c) => c.passed);
  }

  print(out: (line: string) => void = console.log): void {
    const line = (c: Check) => {
      out(`  ${c.passed ? 'PASS' : 'FAIL'}  ${c.name}`);
      if (!c.passed && c.detail !== undefined) out(`        ${JSON.stringify(c.detail)}`);
    };
    out('Steps');
    this.steps.forEach(line);
    out('Invariants');
    this.invariants.forEach(line);
    const all = [...this.steps, ...this.invariants];
    out(`RESULT: ${this.passed ? 'PASS' : 'FAIL'} (${all.filter((c) => c.passed).length}/${all.length} checks passed)`);
  }
}
