import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * The QR code on an admit card holds a public URL:
 *   {publicBaseUrl}/verify?card={cardId}&v={version}&sig={signature}
 * signature = first 16 bytes of HMAC-SHA256(secret, "{cardId}.{version}"), base64url.
 *
 * The signature proves the QR was issued by us (a forged or edited QR is
 * rejected before the database is even asked). Whether the card is still
 * VALID is decided at scan time from the database, so a superseded or
 * withdrawn card's QR stops working immediately, even though it is printed.
 */

export function qrSignature(secret: string, cardId: string, version: number): string {
  return createHmac('sha256', secret).update(`${cardId}.${version}`).digest().subarray(0, 16).toString('base64url');
}

export function verifyUrl(baseUrl: string, secret: string, cardId: string, version: number): string {
  const params = new URLSearchParams({ card: cardId, v: String(version), sig: qrSignature(secret, cardId, version) });
  return `${baseUrl}/verify?${params.toString()}`;
}

export function signatureValid(secret: string, cardId: string, version: number, sig: string): boolean {
  const expected = Buffer.from(qrSignature(secret, cardId, version));
  const given = Buffer.from(sig);
  return expected.length === given.length && timingSafeEqual(expected, given);
}
