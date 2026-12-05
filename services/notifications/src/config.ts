/**
 * Notification settings. The defaults implement decision DR29 (docs/solution.md):
 * 9 lakh candidates in 30 minutes = 500/s, but SMS takes only 100/s, so 13%
 * go by SMS (at 80/s: 1,17,000 in 24.4 min) and 87% by WhatsApp (500/s:
 * 7,83,000 in 26.1 min), leaving time for fallbacks inside the 30 minutes.
 */
export interface NotificationsConfig {
  smsShare: number;
  /**
   * BullMQ limiter: max jobs started per window, across all workers. 8 per 100 ms
   * (80/s) leaves headroom under the vendor's 100 in any sliding second: at 9 per
   * 100 ms, network jitter bunched requests and the vendor answered 429 about 1%
   * of the time (Scenario 13).
   */
  smsLimit: { max: number; duration: number };
  whatsappLimit: { max: number; duration: number };
  smsUrl: string;
  whatsappUrl: string;
  /** Where vendors post delivery receipts. */
  receiptBaseUrl: string;
  vendorSecret: string;
  /** No SMS receipt after this long (controllable clock): presumed dropped, fall back to WhatsApp. */
  smsReceiptTimeoutMs: number;
  /** WhatsApp receipts arrive late: wait this long before falling back / declaring unreached. */
  whatsappReceiptTimeoutMs: number;
  departmentSimUrl: string;
  departmentSecretSeed: string;
  departments: number;
}

export function loadConfig(): NotificationsConfig {
  return {
    smsShare: Number(process.env.SMS_SHARE ?? 0.13),
    smsLimit: { max: Number(process.env.SMS_MAX_PER_100MS ?? 8), duration: 100 },
    whatsappLimit: { max: Number(process.env.WHATSAPP_MAX_PER_100MS ?? 50), duration: 100 },
    smsUrl: process.env.SMS_VENDOR_URL ?? 'http://sms-vendor:4003',
    whatsappUrl: process.env.WHATSAPP_VENDOR_URL ?? 'http://whatsapp-vendor:4004',
    receiptBaseUrl: process.env.RECEIPT_BASE_URL ?? 'http://notifications:3000',
    vendorSecret: process.env.VENDOR_HMAC_SECRET ?? 'dev-vendor-secret',
    smsReceiptTimeoutMs: Number(process.env.SMS_RECEIPT_TIMEOUT_MS ?? 2 * 60_000),
    whatsappReceiptTimeoutMs: Number(process.env.WHATSAPP_RECEIPT_TIMEOUT_MS ?? 10 * 60_000),
    departmentSimUrl: process.env.DEPARTMENT_SIM_URL ?? 'http://department-sim:4005',
    departmentSecretSeed: process.env.DEPARTMENT_SECRET_SEED ?? 'dev-department-secret-seed',
    departments: 40,
  };
}
