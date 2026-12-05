import { logger } from '@pariksha/shared';
import { createGatewaySimulator } from './app';

const port = Number(process.env.PORT ?? 4001);
const hmacSecret = process.env.GATEWAY_HMAC_SECRET;
if (!hmacSecret) throw new Error('GATEWAY_HMAC_SECRET is required');

const app = createGatewaySimulator({ hmacSecret, stateFile: process.env.STATE_FILE });
app.listen(port, () => logger.info('payment gateway simulator listening', { port }));
