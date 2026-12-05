import { EVENT_TYPES, createQueue, createRedis, createWorker, logger, onShutdown, startClockSync, startEventConsumer } from '@pariksha/shared';
import { prisma, type Tx } from './db';
import { importSnapshot, onCandidatesRegistered, onNormalisationCompleted, type ImportJob } from './inputs';
import { buildRevision, recordDueRevisions, type BuildJob } from './publish';
import { RESULTS_QUEUES } from './queues';
import { syncReadModel } from './read-model';
import { ResultsStorage } from './storage';

// Background worker for the results service (separate process, same image).
//  - "results.events": CandidatesRegistered, NormalisationCompleted
//  - results.import / results.build jobs
//  - every second: record revisions whose minute has passed as LIVE (and
//    announce ResultPublished); every 5 seconds: make the Redis read model match
//    the database (heals a wiped or half-loaded Redis on its own)

const redis = createRedis();
const storage = new ResultsStorage();
const importQueue = createQueue<ImportJob>(RESULTS_QUEUES.import, redis);
const stopClockSync = startClockSync(redis);

const eventWorker = startEventConsumer({
  service: 'results',
  db: prisma,
  connection: redis,
  workerOptions: { concurrency: Number(process.env.WORKER_CONCURRENCY ?? 4) },
  handlers: {
    [EVENT_TYPES.CandidatesRegistered]: onCandidatesRegistered,
    [EVENT_TYPES.NormalisationCompleted]: (event, tx: Tx) => onNormalisationCompleted(event, tx, importQueue),
    'system.ping': async (event, _tx: Tx) => {
      logger.info('pong', { from: event.producer, eventId: event.eventId });
    },
  },
});

const importWorker = createWorker<ImportJob>(RESULTS_QUEUES.import, redis, (job) => importSnapshot(prisma, storage, job.data.normalisationVersionId), {
  concurrency: 1,
  lockDuration: 120_000,
});
const buildWorker = createWorker<BuildJob>(RESULTS_QUEUES.build, redis, (job) => buildRevision(prisma, redis, storage, job.data.revisionId), {
  concurrency: 1,
  lockDuration: 120_000,
});

let ticks = 0;
const timer = setInterval(() => {
  ticks++;
  void recordDueRevisions(prisma).catch((err) => logger.warn('recording live revisions failed', { err }));
  if (ticks % 5 === 0) void syncReadModel(prisma, redis).catch((err) => logger.warn('read model sync failed', { err }));
}, 1000);

void storage.ensureBucket().catch((err) => logger.warn('could not ensure bucket', { err }));
logger.info('results worker started', { queues: [eventWorker.name, ...Object.values(RESULTS_QUEUES)] });

onShutdown(async () => {
  clearInterval(timer);
  await Promise.all([eventWorker.close(), importWorker.close(), buildWorker.close()]);
  await importQueue.close();
  stopClockSync();
  await prisma.$disconnect();
  redis.disconnect();
});
