import type { NextFunction, Request, RequestHandler, Response } from 'express';
import jwt from 'jsonwebtoken';

/**
 * Authentication and authorisation, shared by every service (decision DR27).
 *
 * - The identity service signs short-lived access tokens (JWT, HS256, 15 min).
 * - Every service verifies them with this middleware and decides on the
 *   SERVER, per route, who may do what. A candidate may only touch their own
 *   records (invariant 10): routes that take an applicant id check it against
 *   the token's applicantId.
 * - Machine clients (the scenario runner, simulators, internal jobs) use the
 *   internal token instead; it acts as role INTERNAL, allowed everywhere.
 *
 * HS256 with one shared secret keeps the demo simple; in production identity
 * would sign with a private key (RS256) and services would only hold the public
 * key, so no service could mint tokens.
 */

export const ROLES = ['CANDIDATE', 'CONTROLLER', 'FINANCE', 'SUBJECT_EXPERT', 'SCANNING_OPERATOR', 'HELPDESK', 'DEPARTMENT'] as const;
export type Role = (typeof ROLES)[number];

export interface AuthUser {
  userId: string;
  role: Role | 'INTERNAL';
  username: string;
  /** Set for CANDIDATE: the only applicant whose records they may access. */
  applicantId?: string;
  /** Set for DEPARTMENT: the recruiting department they represent. */
  departmentCode?: string;
}

export type AuthedRequest = Request & { user?: AuthUser };

export const ACCESS_TOKEN_TTL_SECONDS = 15 * 60;

function secret(): string {
  const s = process.env.JWT_SECRET;
  if (!s) throw new Error('JWT_SECRET is not set');
  return s;
}

export function signAccessToken(user: Omit<AuthUser, 'role'> & { role: Role }, ttlSeconds = ACCESS_TOKEN_TTL_SECONDS): string {
  return jwt.sign(
    { role: user.role, username: user.username, applicantId: user.applicantId, departmentCode: user.departmentCode },
    secret(),
    { algorithm: 'HS256', subject: user.userId, expiresIn: ttlSeconds, issuer: 'parikshahub-identity' },
  );
}

export function verifyAccessToken(token: string): AuthUser | null {
  try {
    const p = jwt.verify(token, secret(), { algorithms: ['HS256'], issuer: 'parikshahub-identity' }) as jwt.JwtPayload;
    if (!p.sub || !ROLES.includes(p.role)) return null;
    return { userId: p.sub, role: p.role, username: p.username, applicantId: p.applicantId, departmentCode: p.departmentCode };
  } catch {
    return null; // expired, wrong signature, malformed
  }
}

function internalCaller(req: Request): boolean {
  const expected = process.env.INTERNAL_TOKEN;
  return !!expected && req.header('x-internal-token') === expected;
}

/** Who is calling, or null. */
export function identify(req: Request): AuthUser | null {
  if (internalCaller(req)) return { userId: 'internal', role: 'INTERNAL', username: 'internal' };
  const h = req.header('authorization');
  if (!h?.startsWith('Bearer ')) return null;
  return verifyAccessToken(h.slice(7));
}

/**
 * Allow only these roles (INTERNAL is always allowed). 401 without a valid
 * token, 403 with a valid token for the wrong role.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function allow(...roles: Role[]): RequestHandler<any> {
  return (req: Request, res: Response, next: NextFunction) => {
    const user = identify(req);
    if (!user) return void res.status(401).json({ error: 'authentication required' });
    if (user.role !== 'INTERNAL' && !roles.includes(user.role)) return void res.status(403).json({ error: 'not allowed for your role' });
    (req as AuthedRequest).user = user;
    next();
  };
}

/**
 * Invariant 10: a CANDIDATE may only access their own applicant id (taken
 * from the route parameter `param`). Staff roles that passed allow() are not
 * restricted here. Use after allow().
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function ownApplicantOnly(param = 'id'): RequestHandler<any> {
  return (req: Request, res: Response, next: NextFunction) => {
    const user = (req as AuthedRequest).user;
    if (user?.role === 'CANDIDATE' && user.applicantId !== String(req.params[param])) {
      // Same answer as for a record that does not exist: reveal nothing.
      return void res.status(404).json({ error: 'not found' });
    }
    next();
  };
}

export function userOf(req: Request): AuthUser | undefined {
  return (req as AuthedRequest).user;
}
