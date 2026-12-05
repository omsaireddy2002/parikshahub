import { createRedis, logger, startClockSync } from '@pariksha/shared';
import { createDepartmentSimulator } from './app';

// The department simulator follows the shared test clock (in Redis), so a
// department can be "down for a day" and come back when the clock is moved.
const port = Number(process.env.PORT ?? 4005);
const redis = createRedis();
startClockSync(redis);
const app = createDepartmentSimulator({ secretSeed: process.env.DEPARTMENT_SECRET_SEED ?? 'dev-department-secret-seed', departments: 40 });
app.listen(port, () => logger.info('department simulator listening', { port }));
