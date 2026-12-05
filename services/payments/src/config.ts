export interface PaymentsConfig {
  /** ₹500 exam fee, in paise so money is always an integer. */
  examFeePaise: number;
  /** Where the gateway should send callbacks for our orders. */
  callbackUrl: string;
  /** Shared secret the gateway signs callbacks with. */
  gatewayHmacSecret: string;
  /** An order still open after this long is checked by reconciliation. */
  reconcileAfterMs: number;
  /** ₹100 per question objected to (Finance), in paise. */
  objectionFeePaise: number;
}

export const EXAM_FEE = 'EXAM_FEE';
export const OBJECTION = 'OBJECTION';
/** The fee reference of an objection: one payment per applicant + key version + question. */
export const objectionRef = (keyVersionId: string, question: number) => `${keyVersionId}:${question}`;

export function loadConfig(): PaymentsConfig {
  const secret = process.env.GATEWAY_HMAC_SECRET;
  if (!secret) throw new Error('GATEWAY_HMAC_SECRET is required');
  return {
    examFeePaise: Number(process.env.EXAM_FEE_PAISE ?? 50_000),
    callbackUrl: process.env.CALLBACK_URL ?? 'http://payments:3000/gateway/callback',
    gatewayHmacSecret: secret,
    reconcileAfterMs: Number(process.env.RECONCILE_AFTER_MS ?? 15 * 60_000),
    objectionFeePaise: Number(process.env.OBJECTION_FEE_PAISE ?? 10_000),
  };
}
