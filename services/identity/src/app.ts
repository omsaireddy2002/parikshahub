import bcrypt from 'bcryptjs';
import type Redis from 'ioredis';
import { ACCESS_TOKEN_TTL_SECONDS, ROLES, allow, createServiceApp, requireInternalToken, signAccessToken, userOf, type Role } from '@pariksha/shared';
import { Prisma, PrismaClient } from '../generated/prisma';

/**
 * Identity: logins and roles. POST /auth/login returns a short-lived access
 * token (15 minutes) that every other service verifies with the shared
 * middleware. There is no refresh token: after 15 minutes the user logs in
 * again (simple, and a stolen token is useful only briefly).
 */

// A fixed hash to compare against when the username does not exist, so a
// wrong username and a wrong password take the same time.
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', 10);

export function createIdentityApp(opts: { db: PrismaClient; redis: Redis }) {
  const { db, redis } = opts;
  return createServiceApp({
    service: 'identity',
    db,
    redis,
    trustProxy: 1,
    registerRoutes: (app) => {
      app.post('/auth/login', async (req, res) => {
        const { username, password } = (req.body ?? {}) as { username?: unknown; password?: unknown };
        if (typeof username !== 'string' || typeof password !== 'string' || username.length > 100 || password.length > 200) {
          return void res.status(400).json({ error: 'username and password are required' });
        }
        // Brute-force guard: 10 failed logins per username per 15 minutes (shared across instances).
        const failKey = `rl:login:fail:${username.toLowerCase()}`;
        if (Number(await redis.get(failKey).catch(() => 0)) >= 10) return void res.status(429).json({ error: 'too many failed logins; try again later' });

        const user = await db.user.findUnique({ where: { username: username.toLowerCase() } });
        const ok = await bcrypt.compare(password, user?.passwordHash ?? DUMMY_HASH);
        if (!user || !ok) {
          const n = await redis.incr(failKey).catch(() => 0);
          if (n === 1) await redis.expire(failKey, 900).catch(() => undefined);
          return void res.status(401).json({ error: 'wrong username or password' });
        }
        await db.user.update({ where: { id: user.id }, data: { lastLoginAt: new Date() } });
        const accessToken = signAccessToken({
          userId: user.id,
          role: user.role as Role,
          username: user.username,
          applicantId: user.applicantId ?? undefined,
          departmentCode: user.departmentCode ?? undefined,
        });
        res.json({
          accessToken,
          tokenType: 'Bearer',
          expiresInSeconds: ACCESS_TOKEN_TTL_SECONDS,
          user: { username: user.username, role: user.role, displayName: user.displayName, applicantId: user.applicantId, departmentCode: user.departmentCode },
        });
      });

      /** Who am I? (any logged-in role) */
      app.get('/auth/me', allow(...ROLES), (req, res) => {
        res.json(userOf(req));
      });

      /** Create or update a login (demo seed and operations; internal token only). */
      app.post('/internal/users', requireInternalToken, async (req, res) => {
        const b = (req.body ?? {}) as { username?: string; password?: string; role?: string; applicantId?: string; departmentCode?: string; displayName?: string };
        if (!b.username || !b.password || !ROLES.includes(b.role as Role) || !b.displayName) {
          return void res.status(400).json({ error: 'username, password, role and displayName are required' });
        }
        if (b.role === 'CANDIDATE' && !b.applicantId) return void res.status(400).json({ error: 'a CANDIDATE login needs applicantId' });
        const data = {
          passwordHash: await bcrypt.hash(b.password, 10),
          role: b.role as Role,
          applicantId: b.role === 'CANDIDATE' ? b.applicantId : null,
          departmentCode: b.role === 'DEPARTMENT' ? (b.departmentCode ?? null) : null,
          displayName: b.displayName,
        };
        try {
          const user = await db.user.upsert({ where: { username: b.username.toLowerCase() }, create: { username: b.username.toLowerCase(), ...data }, update: data });
          res.status(201).json({ id: user.id, username: user.username, role: user.role });
        } catch (err) {
          if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') return void res.status(409).json({ error: 'that applicant already has a login' });
          throw err;
        }
      });
    },
  });
}
