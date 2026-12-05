import { TRACE_HEADER, currentTraceId } from '@pariksha/shared';

/**
 * Scoring's documented readiness API (GET /internal/readiness). Results asks
 * it before scheduling a publication or a revision, and stores the answer in
 * the revision. Only scheduling needs scoring; serving results never does.
 */
export interface Readiness {
  normalisationVersionId: string;
  version: number;
  keyVersionIds: Record<string, string>;
  ready: boolean;
  blockers: string[];
  [k: string]: unknown;
}

export interface ScoringClient {
  readiness(normalisationVersionId: string): Promise<Readiness | null>;
}

export class HttpScoringClient implements ScoringClient {
  constructor(
    private readonly baseUrl = process.env.SCORING_URL ?? 'http://scoring:3000',
    private readonly token = process.env.INTERNAL_TOKEN ?? '',
  ) {}

  async readiness(normalisationVersionId: string): Promise<Readiness | null> {
    const res = await fetch(`${this.baseUrl}/internal/readiness?normalisationVersionId=${normalisationVersionId}`, {
      headers: { 'x-internal-token': this.token, [TRACE_HEADER]: currentTraceId() ?? '' },
      signal: AbortSignal.timeout(15_000),
    });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`scoring readiness returned ${res.status}`);
    return (await res.json()) as Readiness;
  }
}
