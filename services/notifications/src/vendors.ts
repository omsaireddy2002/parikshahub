import { TRACE_HEADER, currentTraceId } from '@pariksha/shared';

/**
 * Client for the SMS and WhatsApp vendors (simulators in this repo). Every
 * send carries an idempotency key (the notification id): if a request the
 * vendor already accepted is retried (timeout, worker crash), the vendor
 * returns the same message id and sends nothing new.
 */

export class VendorRateLimited extends Error {}
export class VendorRejected extends Error {}

export interface SendInput {
  idempotencyKey: string;
  to: string;
  text: string;
  receiptUrl: string;
}

export interface VendorClient {
  send(channel: 'SMS' | 'WHATSAPP', input: SendInput): Promise<{ messageId: string }>;
}

export class HttpVendorClient implements VendorClient {
  constructor(private readonly urls: { SMS: string; WHATSAPP: string }) {}

  async send(channel: 'SMS' | 'WHATSAPP', input: SendInput) {
    const res = await fetch(`${this.urls[channel]}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [TRACE_HEADER]: currentTraceId() ?? '' },
      body: JSON.stringify(input),
      signal: AbortSignal.timeout(15_000), // generous: a retried send is safe (idempotency key)
    });
    if (res.status === 429) throw new VendorRateLimited(`${channel} vendor: rate limited`);
    if (res.status >= 400 && res.status < 500) throw new VendorRejected(`${channel} vendor rejected the message: ${res.status}`);
    if (!res.ok) throw new Error(`${channel} vendor error ${res.status}`);
    return (await res.json()) as { messageId: string };
  }
}
