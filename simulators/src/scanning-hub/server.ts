import { logger } from '@pariksha/shared';
import { createScanningHub } from './app';

const port = Number(process.env.PORT ?? 4002);
const app = createScanningHub({
  scoringUrl: process.env.SCORING_URL ?? 'http://scoring:3000',
  internalToken: process.env.INTERNAL_TOKEN ?? 'dev-internal-token',
  keySeed: Number(process.env.KEY_SEED ?? 2026),
});
app.listen(port, () => logger.info('scanning hub simulator listening', { port }));
