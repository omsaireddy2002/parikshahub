import type { Db } from '../db';
import { signatureValid } from './qr';

/**
 * Public QR verification (invariant 8). Anyone (an invigilator at the gate)
 * can scan a card. The answer is VALID only for the current, GENERATED
 * version; a replaced or withdrawn card is INVALID with the reason. A forged
 * or edited QR is rejected on its signature without revealing anything.
 * Only what is printed on the card is shown: name, centre, shift.
 */
export type VerifyResult =
  | { result: 'VALID'; cardId: string; version: number; name: string; centre: string; districtCode: string; shift: number }
  | { result: 'INVALID'; reason: string; currentVersion?: number };

export async function verifyCard(db: Db, secret: string, q: { card?: string; v?: string; sig?: string }): Promise<VerifyResult> {
  const version = Number(q.v);
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (!q.card || !uuid.test(q.card) || !Number.isInteger(version) || !q.sig) {
    return { result: 'INVALID', reason: 'malformed QR code' };
  }
  if (!signatureValid(secret, q.card, version, q.sig)) return { result: 'INVALID', reason: 'signature does not match: not issued by the board' };

  const card = await db.admitCard.findUnique({ where: { id: q.card } });
  if (!card || card.version !== version) return { result: 'INVALID', reason: 'unknown card' };

  if (card.status === 'GENERATED') {
    return {
      result: 'VALID',
      cardId: card.id,
      version: card.version,
      name: card.printedName,
      centre: `${card.centreName} (${card.centreId})`,
      districtCode: card.districtCode,
      shift: card.shift,
    };
  }
  if (card.status === 'SUPERSEDED') {
    const latest = await db.admitCard.findFirst({ where: { applicantId: card.applicantId }, orderBy: { version: 'desc' }, select: { version: true } });
    return { result: 'INVALID', reason: `replaced by a newer card (${card.endReason ?? 'superseded'})`, currentVersion: latest?.version };
  }
  if (card.status === 'WITHDRAWN') return { result: 'INVALID', reason: `withdrawn (${card.endReason ?? 'no longer allocated'})` };
  return { result: 'INVALID', reason: 'card not issued yet' };
}
