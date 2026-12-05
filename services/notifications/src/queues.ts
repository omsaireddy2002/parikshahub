import type { Queue } from 'bullmq';
import type Redis from 'ioredis';
import { createQueue, type TracedJobData } from '@pariksha/shared';

/**
 * Notification queues:
 *   notifications.import    read a published revision's file, create notifications and department deliveries
 *   notifications.sms       one job per SMS, jobId = notification id; GLOBAL rate limit (all workers) 80/s
 *   notifications.whatsapp  one job per WhatsApp message, jobId = notification id; global limit 500/s
 * The limits are BullMQ limiters stored in Redis, so adding worker copies never
 * sends faster: extra work waits in the queue (back-pressure), it is not lost.
 */
export const NOTIFICATION_QUEUES = {
  import: 'notifications.import',
  sms: 'notifications.sms',
  whatsapp: 'notifications.whatsapp',
  maintenance: 'notifications.maintenance',
} as const;
export type QueueNames = typeof NOTIFICATION_QUEUES;

export interface ImportJob {
  revisionId: string;
  archiveBucket: string;
  archiveKey: string;
  rowsSha256: string;
}
export interface SendJob {
  notificationId: string;
}

export interface NotificationQueues {
  import: Queue<TracedJobData<ImportJob>>;
  SMS: Queue<TracedJobData<SendJob>>;
  WHATSAPP: Queue<TracedJobData<SendJob>>;
}

export function createNotificationQueues(redis: Redis, names: Omit<QueueNames, 'maintenance'> = NOTIFICATION_QUEUES): NotificationQueues {
  return {
    import: createQueue<ImportJob>(names.import, redis),
    SMS: createQueue<SendJob>(names.sms, redis),
    WHATSAPP: createQueue<SendJob>(names.whatsapp, redis),
  };
}

/** Enqueue send jobs in bulk (jobId = notification id: adding one twice is ignored). */
export async function enqueueSends(q: NotificationQueues, channel: 'SMS' | 'WHATSAPP', ids: string[], traceId: string): Promise<void> {
  for (let i = 0; i < ids.length; i += 1000) {
    // 12 attempts with doubling back-off (1 s ... ~34 min) ride out a vendor outage of about an hour.
    await q[channel].addBulk(
      ids.slice(i, i + 1000).map((id) => ({
        name: 'send',
        data: { notificationId: id, traceId },
        opts: { jobId: id, attempts: 12, backoff: { type: 'exponential', delay: 1000 } },
      })),
    );
  }
}
