import { createHash, randomUUID } from 'node:crypto';
import express, { type Express } from 'express';
import { hmacSha256Hex, logger, traceMiddleware } from '@pariksha/shared';

/**
 * Messaging vendor simulator: one program, run twice with different settings.
 *
 *   SMS vendor       capacity 100/s; beyond that 429. Silently drops ~2% (accepts
 *                    the message, never delivers it, never sends a receipt).
 *                    Receipts for the rest arrive after about a second.
 *   WhatsApp vendor  high capacity, no drops, receipts arrive late (tens of seconds).
 *
 * Both de-duplicate by idempotency key: a retried send returns the original
 * message id and is not sent again.
 *
 * Fault switches (POST /admin/faults, unsent fields keep their value):
 *   capacityPerSecond  requests accepted in any sliding 1-second window
 *   dropRate           share of accepted messages silently dropped (0..1, chosen by key hash)
 *   receiptDelayMs     how long after acceptance the receipt is posted
 *   down               answer 503 to every send
 * Inspection: GET /admin/stats, POST /admin/reset.
 */

export interface VendorFaults {
  capacityPerSecond: number;
  dropRate: number;
  receiptDelayMs: number;
  down: boolean;
}

interface Message {
  messageId: string;
  to: string;
  text: string;
  dropped: boolean;
}

export function createMessagingVendor(opts: { name: string; vendorSecret: string; defaults: VendorFaults }): Express {
  let faults: VendorFaults = { ...opts.defaults };
  let byKey = new Map<string, Message>();
  let perRecipientText = new Map<string, number>();
  // Timestamps (ms) of accepted requests in the last second, oldest first.
  let window: number[] = [];
  let stats = emptyStats();

  function emptyStats() {
    return { accepted: 0, duplicateKeys: 0, rejected429: 0, dropped: 0, receiptsSent: 0, receiptFailures: 0, maxInAnySecond: 0, duplicateSends: 0 };
  }

  /** Deterministic "random" drop: the same key is always dropped or always delivered. */
  const isDropped = (key: string) => parseInt(createHash('sha256').update(key).digest('hex').slice(0, 8), 16) % 10_000 < Math.round(faults.dropRate * 10_000);

  async function postReceipt(url: string, body: object) {
    const raw = JSON.stringify(body);
    for (let attempt = 1; attempt <= 5; attempt++) {
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-vendor-signature': hmacSha256Hex(opts.vendorSecret, raw) },
          body: raw,
          signal: AbortSignal.timeout(5000),
        });
        if (res.status < 500) {
          stats.receiptsSent++;
          return;
        }
      } catch {
        // retry below
      }
      await new Promise((r) => setTimeout(r, 1000 * attempt));
    }
    stats.receiptFailures++;
  }

  const app = express();
  app.use(express.json());
  app.use(traceMiddleware);

  app.get('/health', (_req, res) => void res.json({ status: 'ok', service: opts.name }));

  app.post('/messages', (req, res) => {
    const { idempotencyKey, to, text, receiptUrl } = (req.body ?? {}) as Record<string, unknown>;
    if (typeof idempotencyKey !== 'string' || typeof to !== 'string' || typeof text !== 'string' || typeof receiptUrl !== 'string') {
      return void res.status(400).json({ error: 'idempotencyKey, to, text and receiptUrl are required' });
    }
    if (faults.down) return void res.status(503).json({ error: 'vendor unavailable' });

    // Rate limit: every request counts, in a sliding one-second window.
    const t = Date.now();
    while (window.length > 0 && window[0] <= t - 1000) window.shift();
    if (window.length >= faults.capacityPerSecond) {
      stats.rejected429++;
      return void res.status(429).json({ error: `more than ${faults.capacityPerSecond} requests per second` });
    }
    window.push(t);
    stats.maxInAnySecond = Math.max(stats.maxInAnySecond, window.length);

    const existing = byKey.get(idempotencyKey);
    if (existing) {
      stats.duplicateKeys++;
      return void res.status(200).json({ messageId: existing.messageId, duplicate: true });
    }

    const msg: Message = { messageId: randomUUID(), to, text, dropped: isDropped(idempotencyKey) };
    byKey.set(idempotencyKey, msg);
    stats.accepted++;
    // A real duplicate: the same text reached the same recipient twice through different keys.
    const rt = `${to}|${text}`;
    const seen = (perRecipientText.get(rt) ?? 0) + 1;
    perRecipientText.set(rt, seen);
    if (seen > 1) stats.duplicateSends++;

    if (msg.dropped) stats.dropped++;
    else setTimeout(() => void postReceipt(receiptUrl, { messageId: msg.messageId, idempotencyKey, status: 'DELIVERED', deliveredAt: new Date().toISOString() }), faults.receiptDelayMs);
    res.status(202).json({ messageId: msg.messageId });
  });

  app.post('/admin/faults', (req, res) => {
    const b = (req.body ?? {}) as Partial<VendorFaults>;
    faults = { ...faults, ...Object.fromEntries(Object.entries(b).filter(([k]) => k in faults)) };
    logger.info('vendor faults set', { vendor: opts.name, faults });
    res.json(faults);
  });

  app.get('/admin/stats', (_req, res) => void res.json({ vendor: opts.name, faults, ...stats, messages: byKey.size, recipients: new Set([...byKey.values()].map((m) => m.to)).size }));

  app.post('/admin/reset', (_req, res) => {
    faults = { ...opts.defaults };
    byKey = new Map();
    perRecipientText = new Map();
    window = [];
    stats = emptyStats();
    res.json({ reset: true });
  });

  return app;
}
