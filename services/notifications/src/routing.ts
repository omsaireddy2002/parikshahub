import { createHash } from 'node:crypto';

/**
 * Pure rules: which channel a candidate is notified on first, and which
 * candidates each department receives.
 */

/**
 * Primary channel: a fixed share of candidates (chosen by a hash of their id,
 * so the split is stable across retries and re-runs) go by SMS, the rest by
 * WhatsApp. See decision DR29 for why the share is 13%.
 */
export function primaryChannel(candidateId: string, smsShare: number): 'SMS' | 'WHATSAPP' {
  const bucket = parseInt(createHash('sha256').update(candidateId).digest('hex').slice(0, 8), 16) % 10_000;
  return bucket < Math.round(smsShare * 10_000) ? 'SMS' : 'WHATSAPP';
}

export const TOTAL_POSTS = 3200;
export const TOTAL_APPLICANTS = 900_000;

export interface MeritLine {
  applicantId: string;
  rollNumber: string;
  name: string;
  rank: number;
  normalisedHundredths: number;
}

export const departmentCode = (i: number) => `DEPT-${String(i).padStart(2, '0')}`;

/**
 * Selections per department (a stated simplification, DR30): the board fills
 * 3,200 posts from 9 lakh applicants (0.36%); for a smaller exam the same
 * proportion is selected (at least one per department). Selected candidates
 * are dealt to the 40 departments in merit order (rank 1 to DEPT-01, rank 2 to
 * DEPT-02, ...), so every department gets candidates from the whole merit range.
 */
export function selections(lines: MeritLine[], departments: number): Map<string, MeritLine[]> {
  const selectedCount = Math.min(lines.length, Math.max(departments, Math.round((lines.length * TOTAL_POSTS) / TOTAL_APPLICANTS)));
  const top = [...lines].sort((a, b) => a.rank - b.rank).slice(0, selectedCount);
  const out = new Map<string, MeritLine[]>();
  for (let i = 1; i <= departments; i++) out.set(departmentCode(i), []);
  top.forEach((l, i) => out.get(departmentCode((i % departments) + 1))!.push(l));
  return out;
}
