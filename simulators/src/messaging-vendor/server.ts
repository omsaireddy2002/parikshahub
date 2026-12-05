import { logger } from '@pariksha/shared';
import { createMessagingVendor } from './app';

// Run as the SMS vendor or the WhatsApp vendor, depending on the environment.
const name = process.env.VENDOR_NAME ?? 'sms';
const port = Number(process.env.PORT ?? 4003);
const app = createMessagingVendor({
  name,
  vendorSecret: process.env.VENDOR_HMAC_SECRET ?? 'dev-vendor-secret',
  defaults: {
    capacityPerSecond: Number(process.env.CAPACITY_PER_SECOND ?? 100),
    dropRate: Number(process.env.DROP_RATE ?? 0.02),
    receiptDelayMs: Number(process.env.RECEIPT_DELAY_MS ?? 1000),
    down: false,
  },
});
app.listen(port, () => logger.info('messaging vendor simulator listening', { vendor: name, port }));
