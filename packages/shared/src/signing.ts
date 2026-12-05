import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * HMAC-SHA256 signatures for messages that cross a trust boundary
 * (payment gateway callbacks now, department notifications later).
 * The signature is the hex HMAC of the exact raw body bytes.
 */
export function hmacSha256Hex(secret: string, body: string | Buffer): string {
  return createHmac('sha256', secret).update(body).digest('hex');
}

/** Constant-time comparison so an attacker cannot learn the signature byte by byte. */
export function verifyHmacSha256(secret: string, body: string | Buffer, signature: string | undefined): boolean {
  if (!signature || !/^[0-9a-f]{64}$/i.test(signature)) return false;
  const expected = Buffer.from(hmacSha256Hex(secret, body), 'hex');
  const given = Buffer.from(signature, 'hex');
  return expected.length === given.length && timingSafeEqual(expected, given);
}

/**
 * Signed webhooks to recruiting departments (documented for them in docs/events.md):
 *
 *   X-PH-Timestamp: <unix seconds when sent>
 *   X-PH-Signature: hex HMAC-SHA256(departmentSecret, "<timestamp>.<raw body>")
 *
 * Signing the timestamp with the body means an old message cannot be replayed
 * with a fresh timestamp. The receiver rejects timestamps more than
 * `toleranceSeconds` away from its own clock.
 */
export function signWebhook(secret: string, timestampSeconds: number, rawBody: string): string {
  return hmacSha256Hex(secret, `${timestampSeconds}.${rawBody}`);
}

export function verifyWebhook(
  secret: string,
  rawBody: string,
  timestampHeader: string | undefined,
  signatureHeader: string | undefined,
  nowSeconds = Math.floor(Date.now() / 1000),
  toleranceSeconds = 300,
): { ok: true } | { ok: false; reason: 'missing headers' | 'stale timestamp' | 'bad signature' } {
  const ts = Number(timestampHeader);
  if (!timestampHeader || !signatureHeader || !Number.isInteger(ts)) return { ok: false, reason: 'missing headers' };
  if (Math.abs(nowSeconds - ts) > toleranceSeconds) return { ok: false, reason: 'stale timestamp' };
  return verifyHmacSha256(secret, `${ts}.${rawBody}`, signatureHeader) ? { ok: true } : { ok: false, reason: 'bad signature' };
}

/** Dev/demo department secrets, derived from a seed both sides know. Production: issued per department. */
export function departmentSecret(seed: string, departmentCode: string): string {
  return hmacSha256Hex(seed, `department:${departmentCode}`);
}
