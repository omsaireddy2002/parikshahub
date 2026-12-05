import { EVENT_TYPES, createRedis, createWorker, logger, onShutdown, startClockSync, startEventConsumer } from '@pariksha/shared';
import { onAlertRaised } from './alerts';
import { onCandidatesMoved } from './moves';
import { loadConfig } from './config';
import { prisma, type Tx } from './db';
import { dispatchDepartmentDeliveries, ensureDepartments } from './departments';
import { importRevision, onResultPublished, readRevisionFile, storageClient } from './intake';
import { createNotificationQueues, NOTIFICATION_QUEUES, type ImportJob, type SendJob } from './queues';
import { sendNotification, sweepReceipts } from './sending';
import { HttpVendorClient } from './vendors';

// Background worker for notifications (any number of copies may run):
//  - "notifications.events": ResultPublished, AlertRaised, CandidatesMoved (centre cancelled)
//  - notifications.import: create a revision's notifications and department deliveries
//  - notifications.sms / .whatsapp: send, under a GLOBAL rate limit per vendor
//  - every 2 s: receipt timeouts and fallbacks; department webhook deliveries

const redis = createRedis();
const config = loadConfig();
const queues = createNotificationQueues(redis);
const vendor = new HttpVendorClient({ SMS: config.smsUrl, WHATSAPP: config.whatsappUrl });
const s3 = storageClient();
const stopClockSync = startClockSync(redis);

const eventWorker = startEventConsumer({
  service: 'notifications',
  db: prisma,
  connection: redis,
  workerOptions: { concurrency: 2 },
  handlers: {
    [EVENT_TYPES.ResultPublished]: (event, tx: Tx) => onResultPublished(event, tx, queues),
    [EVENT_TYPES.AlertRaised]: onAlertRaised,
    [EVENT_TYPES.CandidatesMoved]: (event, tx: Tx) => onCandidatesMoved(event, tx, { queues, config }),
  },
});

const importWorker = createWorker<ImportJob>(
  NOTIFICATION_QUEUES.import,
  redis,
  (job) => importRevision(prisma, { queues, config, readLines: (b, k) => readRevisionFile(s3, b, k) }, job.data),
  { concurrency: 1, lockDuration: 120_000 },
);

// The limiter is shared by every copy of this worker (it lives in Redis), so
// SMS never goes above 80/s however many workers run: the vendor allows 100/s.
const smsWorker = createWorker<SendJob>(NOTIFICATION_QUEUES.sms, redis, (job) => sendNotification(prisma, vendor, config, job.data.notificationId), {
  concurrency: 5, // ~10 ms per vendor call: 5 in flight is plenty for 80/s
  limiter: config.smsLimit,
});
const whatsappWorker = createWorker<SendJob>(NOTIFICATION_QUEUES.whatsapp, redis, (job) => sendNotification(prisma, vendor, config, job.data.notificationId), {
  // Enough in flight for 500/s; more only piles requests onto the vendor (seen: 5 s timeouts at 50).
  concurrency: 20,
  limiter: config.whatsappLimit,
});

let busy = false;
const timer = setInterval(() => {
  if (busy) return;
  busy = true;
  void (async () => {
    try {
      await sweepReceipts(prisma, queues, config);
      await dispatchDepartmentDeliveries(prisma);
    } catch (err) {
      logger.warn('notifications maintenance pass failed', { err });
    } finally {
      busy = false;
    }
  })();
}, 2000);

void ensureDepartments(prisma, config).catch((err) => logger.warn('could not register departments', { err }));
logger.info('notifications worker started', { queues: [eventWorker.name, ...Object.values(NOTIFICATION_QUEUES)] });

onShutdown(async () => {
  clearInterval(timer);
  await Promise.all([eventWorker.close(), importWorker.close(), smsWorker.close(), whatsappWorker.close()]);
  await Promise.all([queues.import.close(), queues.SMS.close(), queues.WHATSAPP.close()]);
  stopClockSync();
  await prisma.$disconnect();
  redis.disconnect();
});
