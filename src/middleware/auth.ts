import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { Types } from 'mongoose';
import { User } from '../models/User';
import { logError } from '../utils/logger';

export interface AuthRequest extends Request {
  userId?: string;
}

/** How long a successful "user exists" lookup is trusted (per process). */
export const AUTH_CACHE_TTL_MS = 30_000;
const AUTH_CACHE_MAX = 10_000;

interface AuthCacheEntry {
  /** passwordChangedAt in whole seconds (0 if never changed). */
  changedAtSec: number;
  expires: number;
}
const authCache = new Map<string, AuthCacheEntry>();

/**
 * Drop cached auth state. Call after deleting a user or changing their password so the
 * change applies immediately in this process (other instances converge within the TTL).
 */
export function invalidateAuthCache(userId?: string): void {
  if (userId === undefined) authCache.clear();
  else authCache.delete(String(userId));
}

type UserAuthState = { _id: unknown; passwordChangedAt?: Date };

/** Returns passwordChangedAt (seconds) for an existing user, or null if the user is gone. */
async function loadAuthState(userId: string): Promise<number | null> {
  const now = Date.now();
  const hit = authCache.get(userId);
  if (hit && hit.expires > now) return hit.changedAtSec;

  // One indexed _id lookup, only the fields we need.
  const user = await User.findById(userId).select('_id passwordChangedAt').lean<UserAuthState | null>();
  if (!user) {
    authCache.delete(userId);
    return null; // negative results are never cached
  }
  const changedAtSec = user.passwordChangedAt ? Math.floor(new Date(user.passwordChangedAt).getTime() / 1000) : 0;
  if (authCache.size >= AUTH_CACHE_MAX) authCache.clear();
  authCache.set(userId, { changedAtSec, expires: now + AUTH_CACHE_TTL_MS });
  return changedAtSec;
}

interface TokenPayload {
  userId: string;
  iat?: number;
}

/** True if the token was issued before the password last changed (whole-second compare). */
const issuedBeforePasswordChange = (iat: number | undefined, changedAtSec: number): boolean =>
  changedAtSec > 0 && (iat === undefined || iat < changedAtSec);

export const authenticate = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction
): Promise<void> => {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    res.status(401).json({ success: false, data: null, error: 'Unauthorized' });
    return;
  }

  const token = authHeader.split(' ')[1];
  const secret = process.env.JWT_SECRET;
  if (!secret) {
    res.status(500).json({ success: false, data: null, error: 'Server misconfiguration' });
    return;
  }

  let payload: TokenPayload;
  try {
    payload = jwt.verify(token, secret, { algorithms: ['HS256'] }) as TokenPayload;
  } catch {
    res.status(401).json({ success: false, data: null, error: 'Invalid or expired token' });
    return;
  }

  if (typeof payload.userId !== 'string' || !Types.ObjectId.isValid(payload.userId)) {
    res.status(401).json({ success: false, data: null, error: 'Invalid or expired token' });
    return;
  }

  try {
    const changedAtSec = await loadAuthState(payload.userId);
    if (changedAtSec === null || issuedBeforePasswordChange(payload.iat, changedAtSec)) {
      res.status(401).json({ success: false, data: null, error: 'Invalid or expired token' });
      return;
    }
  } catch (err) {
    logError('authenticate: user lookup failed', err);
    res.status(500).json({ success: false, data: null, error: 'Authentication unavailable' });
    return;
  }

  req.userId = payload.userId;
  next();
};

export const adminAuth = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction
): Promise<void> => {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    res.status(401).json({ success: false, error: 'Unauthorized' });
    return;
  }

  const token = authHeader.split(' ')[1];
  const secret = process.env.JWT_SECRET;
  if (!secret) {
    res.status(500).json({ success: false, error: 'Server misconfiguration' });
    return;
  }

  try {
    const payload = jwt.verify(token, secret, { algorithms: ['HS256'] }) as TokenPayload;
    const user = await User.findById(payload.userId).lean<(UserAuthState & { isAdmin?: boolean }) | null>();
    if (user?.passwordChangedAt && issuedBeforePasswordChange(payload.iat, Math.floor(new Date(user.passwordChangedAt).getTime() / 1000))) {
      res.status(401).json({ success: false, error: 'Invalid or expired token' });
      return;
    }
    if (!user?.isAdmin) {
      res.status(403).json({ success: false, error: 'Forbidden' });
      return;
    }
    req.userId = payload.userId;
    next();
  } catch {
    res.status(401).json({ success: false, error: 'Invalid or expired token' });
  }
};
