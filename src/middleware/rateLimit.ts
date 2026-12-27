/**
 * HTTP rate limiting (#323).
 *
 * - Auth endpoints: per IP + email-hash (and a looser per-IP cap), 429 + Retry-After.
 * - Gemini-backed endpoints: per authenticated user per hour (image-bearing ones stricter).
 *   `/chat` keeps its own limiter (chatService.checkRateLimit).
 * - /img/image-proxy: per IP per minute (public endpoint: it is used as <img src>).
 *
 * Counters live in the existing `RateLimit` collection (shared across Fly machines and
 * restarts) except the image proxy, which is high-volume and uses the in-memory store.
 * Set RATE_LIMIT_STORE=memory to use memory everywhere (tests, local without Mongo).
 */
import crypto from 'crypto';
import { Router, Request, Response, NextFunction, Application } from 'express';
import jwt from 'jsonwebtoken';
import { rateLimit, ipKeyGenerator, Options, Store, ClientRateLimitInfo } from 'express-rate-limit';
import { RateLimit } from '../models/RateLimit';

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

function envInt(name: string, fallback: number): number {
  const n = parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * `trust proxy` for Fly.io: the app sits behind exactly one proxy hop (fly-proxy), so the
 * client IP is the last X-Forwarded-For entry. Override with TRUST_PROXY (number of hops,
 * an Express trust-proxy string, or "false") if the topology changes (e.g. a CDN in front).
 */
export function configureTrustProxy(app: Application): void {
  const raw = (process.env.TRUST_PROXY ?? '1').trim();
  if (raw === 'false') app.set('trust proxy', false);
  else if (/^\d+$/.test(raw)) app.set('trust proxy', parseInt(raw, 10));
  else app.set('trust proxy', raw);
}

/** Counter store backed by the existing RateLimit collection (TTL 1h => windows must be <= 1h). */
export class MongoRateLimitStore implements Store {
  localKeys = false;
  private windowMs = HOUR;

  constructor(private readonly keyPrefix: string) {}

  init(options: Options): void {
    if (options.windowMs > HOUR) {
      throw new Error('MongoRateLimitStore supports windows of at most 1 hour (collection TTL)');
    }
    this.windowMs = options.windowMs;
  }

  private id(key: string): string {
    return `${this.keyPrefix}:${key}`;
  }

  async increment(key: string): Promise<ClientRateLimitInfo> {
    const now = Date.now();
    const cutoff = new Date(now - this.windowMs);
    const doc = await RateLimit.findOneAndUpdate(
      { userId: this.id(key), windowStart: { $gt: cutoff } },
      { $inc: { count: 1 } },
      { new: true, sort: { windowStart: -1 } }
    );
    if (doc) {
      return { totalHits: doc.count, resetTime: new Date(doc.windowStart.getTime() + this.windowMs) };
    }
    await RateLimit.create({ userId: this.id(key), windowStart: new Date(now), count: 1 });
    return { totalHits: 1, resetTime: new Date(now + this.windowMs) };
  }

  async decrement(key: string): Promise<void> {
    const cutoff = new Date(Date.now() - this.windowMs);
    await RateLimit.findOneAndUpdate(
      { userId: this.id(key), windowStart: { $gt: cutoff }, count: { $gt: 0 } },
      { $inc: { count: -1 } },
      { sort: { windowStart: -1 } }
    );
  }

  async resetKey(key: string): Promise<void> {
    await RateLimit.deleteMany({ userId: this.id(key) });
  }
}

const TOO_MANY = { success: false, data: null, error: 'Too many requests, please try again later.' };

interface LimiterConfig {
  name: string;
  windowMs: number;
  limit: number;
  key: (req: Request) => string | null; // null => do not limit this request
  skipSuccessfulRequests?: boolean;
  memory?: boolean; // force in-memory store (high-volume endpoints)
}

function makeLimiter(cfg: LimiterConfig) {
  const useMemory = cfg.memory === true || process.env.RATE_LIMIT_STORE === 'memory';
  return rateLimit({
    windowMs: cfg.windowMs,
    limit: cfg.limit,
    standardHeaders: 'draft-6',
    legacyHeaders: false,
    message: TOO_MANY,
    skipSuccessfulRequests: cfg.skipSuccessfulRequests ?? false,
    passOnStoreError: true, // a Mongo hiccup must not take the API down
    ...(useMemory ? {} : { store: new MongoRateLimitStore(cfg.name) }),
    skip: (req) => cfg.key(req) === null,
    keyGenerator: (req) => cfg.key(req) ?? ipKeyGenerator(req.ip ?? ''),
    validate: { trustProxy: false, xForwardedForHeader: false }, // trust proxy is set explicitly in index.ts
  });
}

const ipOf = (req: Request): string => ipKeyGenerator(req.ip ?? '');

function emailHash(body: unknown): string | null {
  const email = (body as { email?: unknown } | undefined)?.email;
  if (typeof email !== 'string' || email.trim() === '') return null;
  return crypto.createHash('sha256').update(email.trim().toLowerCase()).digest('hex').slice(0, 32);
}

const ipEmailKey = (req: Request): string => {
  const h = emailHash(req.body);
  return h ? `${ipOf(req)}|${h}` : ipOf(req);
};

// ─── Auth ────────────────────────────────────────────────────────────────────
// Limiter instances are created lazily so env (RATE_LIMIT_STORE) is read at app wiring time.
export function createAuthRateLimits(): Router {
  const w15 = 15 * MINUTE;
  const router = Router();

  // Failed logins only (successful ones are refunded) so a normal user is never locked out.
  router.post('/login',
    makeLimiter({ name: 'login-ip-email', windowMs: w15, limit: 10, key: ipEmailKey, skipSuccessfulRequests: true }),
    makeLimiter({ name: 'login-ip', windowMs: w15, limit: 100, key: ipOf, skipSuccessfulRequests: true }));
  router.post('/register',
    makeLimiter({ name: 'register-ip-email', windowMs: w15, limit: 10, key: ipEmailKey }),
    makeLimiter({ name: 'register-ip', windowMs: HOUR, limit: 20, key: ipOf }));
  router.post('/google',
    makeLimiter({ name: 'google-ip', windowMs: w15, limit: 10, key: ipOf }));
  router.post('/forgot-password',
    makeLimiter({ name: 'forgot-ip-email', windowMs: HOUR, limit: 5, key: ipEmailKey }),
    makeLimiter({ name: 'forgot-ip', windowMs: HOUR, limit: 20, key: ipOf }));
  router.post('/reset-password',
    makeLimiter({ name: 'reset-ip', windowMs: HOUR, limit: 5, key: ipOf }));
  return router;
}

// ─── Gemini-backed endpoints (per user) ──────────────────────────────────────

/** Heavier, image-bearing (vision) endpoints. */
const AI_IMAGE_ROUTES: Array<[string, RegExp]> = [
  ['POST', /^\/cabinet\/(scan|identify|product-image)\/?$/],
  ['POST', /^\/nutrition\/ocr\/?$/],
  ['POST', /^\/bloodwork\/ocr\/?$/],
];

/** Every other endpoint that calls Gemini (directly, or via fire-and-forget on write). */
const AI_ROUTES: Array<[string, RegExp]> = [
  ['POST', /^\/cabinet\/?$/], // fires research + name translation
  ['PUT', /^\/cabinet\/[^/]+\/?$/], // same, on edit
  ['POST', /^\/cabinet\/(ai-lookup|url-lookup|stack-builder|doctor-questions|first-insight)\/?$/],
  ['POST', /^\/cabinet\/[^/]+\/refresh-research\/?$/],
  ['GET', /^\/cabinet\/(deal-finder|reaction-insights|schedule\/optimized|seasonal-recommendations|cycle-alerts|evidence-scores|redundancies|interactions)\/?$/],
  ['GET', /^\/cabinet\/[^/]+\/research\/?$/],
  ['GET', /^\/chat\/(meal-suggestions|gym-nutrition)\/?$/],
  ['GET', /^\/(digest|recommendations)\/?$/],
  ['GET', /^\/wellness\/score\/?$/],
  ['GET', /^\/export\/pdf\/?$/],
  ['GET', /^\/profile\/export-report\/?$/],
  ['POST', /^\/exercise\/(parse|ai-plan)\/?$/],
  ['POST', /^\/exercise\/[^/]+\/(analyze|suggest|progress)\/?$/],
  ['POST', /^\/goals\/(check-in|interpret|insights)\/?$/],
  ['POST', /^\/history\/weekly-digest\/?$/],
  ['POST', /^\/insights\/(daily-brief|journal-insights)\/?$/],
  ['GET', /^\/insights\/monthly-summary\/?$/],
  ['POST', /^\/nutrition\/(parse|ai-goals)\/?$/],
  ['GET', /^\/nutrition\/search\/?$/],
  ['POST', /^\/bloodwork\/(analyse|interpret)\/?$/],
];

const matches = (table: Array<[string, RegExp]>, req: Request): boolean =>
  table.some(([method, re]) => req.method === method && re.test(req.path));

/** userId from a valid Bearer token; null => unauthenticated (authenticate() will reject it, so don't count it). */
function userKey(req: Request): string | null {
  const header = req.headers.authorization;
  const secret = process.env.JWT_SECRET;
  if (!header || !header.startsWith('Bearer ') || !secret) return null;
  try {
    const payload = jwt.verify(header.split(' ')[1], secret) as { userId?: string };
    return typeof payload.userId === 'string' ? payload.userId : null;
  } catch {
    return null;
  }
}

/** Single app-level middleware: `app.use(createAiRateLimit())`. */
export function createAiRateLimit(): (req: Request, res: Response, next: NextFunction) => void {
  const standard = makeLimiter({
    name: 'ai', windowMs: HOUR, limit: envInt('AI_RATE_LIMIT_PER_HOUR', 200), key: userKey,
  });
  const image = makeLimiter({
    name: 'ai-image', windowMs: HOUR, limit: envInt('AI_IMAGE_RATE_LIMIT_PER_HOUR', 40), key: userKey,
  });
  return (req, res, next) => {
    if (matches(AI_IMAGE_ROUTES, req)) return void image(req, res, next);
    if (matches(AI_ROUTES, req)) return void standard(req, res, next);
    next();
  };
}

// ─── Image proxy (public, per IP) ────────────────────────────────────────────
export function createImageProxyRateLimit() {
  return makeLimiter({
    name: 'img-proxy', windowMs: MINUTE, limit: envInt('IMAGE_PROXY_RATE_LIMIT_PER_MIN', 120), key: ipOf, memory: true,
  });
}
