import { createHash } from 'node:crypto';
import { Rng, encodePng } from '@pariksha/shared';

/**
 * Deterministic answer sheets for the scanning hub simulator.
 *
 * - The "true" answer key of each shift comes from KEY_SEED, so every hub and
 *   the scenario runner agree on it.
 * - A candidate's answers come from (batch seed, applicant id): an ability
 *   between 35% and 90%, about 8% blanks, wrong answers spread over the other
 *   options. Some sheets are marked unreadable (the machine could not read them).
 * - The image is a small PNG: a barcode-like strip from the sheet id and a
 *   10 x 15 grid of bubbles, one per question, filled where marked.
 * Nothing is stored: a sheet is regenerated identically whenever needed.
 */

const OPTIONS = ['A', 'B', 'C', 'D'];
export const QUESTIONS = 150;

export function trueKey(shift: number, keySeed: number): string[] {
  const rng = new Rng(keySeed * 10 + shift);
  return Array.from({ length: QUESTIONS }, () => rng.pick(OPTIONS));
}

function seedFrom(text: string): number {
  return parseInt(createHash('sha256').update(text).digest('hex').slice(0, 8), 16);
}

export interface SheetSpec {
  sheetId: string;
  applicantId: string;
  shift: number;
}

export interface GeneratedSheet {
  sheetId: string;
  image: Buffer;
  contentHash: string;
  omr: { applicantId: string; responses: string; readable: boolean };
}

export function sheetIdFor(applicantId: string): string {
  return `SH-${applicantId}`;
}

export function generateSheet(
  spec: SheetSpec,
  opts: { seed: number; keySeed: number; unreadableRate: number; corrupt?: boolean; altered?: boolean },
): GeneratedSheet {
  const rng = new Rng(seedFrom(`${opts.seed}:${spec.applicantId}`));
  const key = trueKey(spec.shift, opts.keySeed);
  const ability = 0.35 + rng.next() * 0.55;
  let responses = '';
  for (let i = 0; i < QUESTIONS; i++) {
    if (rng.chance(0.08)) responses += '-';
    else if (rng.chance(ability)) responses += key[i];
    else responses += rng.pick(OPTIONS.filter((o) => o !== key[i]));
  }
  const readable = !rng.chance(opts.unreadableRate);
  // "Altered": the same barcode rescanned with different marks (e.g. a second sheet printed with the same id).
  if (opts.altered) responses = responses.slice(0, 149) + (responses[149] === 'A' ? 'B' : 'A');

  const idBits = createHash('sha256').update(spec.sheetId).digest();
  const width = 64;
  const height = 104;
  let image = encodePng(width, height, (x, y) => {
    if (y < 8) return (idBits[Math.floor(x / 8) % 32] >> (x % 8)) & 1 ? [0, 0, 0] : [255, 255, 255]; // barcode strip
    const col = Math.floor(x / 6);
    const row = Math.floor((y - 12) / 6);
    if (y < 12 || col >= 10 || row >= 15 || x % 6 === 5 || (y - 12) % 6 === 5) return [250, 250, 245];
    const q = row * 10 + col;
    const mark = responses[q];
    return mark === '-' ? [220, 220, 220] : [40 + OPTIONS.indexOf(mark) * 40, 40, 40]; // filled bubble
  });
  if (opts.corrupt) image = image.subarray(0, image.length - 23); // a truncated file: the scan broke
  return {
    sheetId: spec.sheetId,
    image,
    contentHash: createHash('sha256').update(image).digest('hex'),
    omr: { applicantId: spec.applicantId, responses, readable },
  };
}
