/** Rate limiting (#323): 429 + Retry-After beyond the cap, normal use unaffected. No network, no Mongo. */
import express, { Request, Response } from 'express';
import request from 'supertest';
import jwt from 'jsonwebtoken';

process.env.RATE_LIMIT_STORE = 'memory';
process.env.JWT_SECRET = 'test-secret';
process.env.AI_RATE_LIMIT_PER_HOUR = '3';
process.env.AI_IMAGE_RATE_LIMIT_PER_HOUR = '2';
process.env.IMAGE_PROXY_RATE_LIMIT_PER_MIN = '3';

const mockFindOneAndUpdate = jest.fn();
const mockCreate = jest.fn();
const mockDeleteMany = jest.fn();
jest.mock('../models/RateLimit', () => ({
  RateLimit: {
    findOneAndUpdate: (...a: unknown[]) => mockFindOneAndUpdate(...a),
    create: (...a: unknown[]) => mockCreate(...a),
    deleteMany: (...a: unknown[]) => mockDeleteMany(...a),
  },
}));

import {
  configureTrustProxy,
  createAuthRateLimits,
  createAiRateLimit,
  createImageProxyRateLimit,
  MongoRateLimitStore,
} from '../middleware/rateLimit';

const ok = (_req: Request, res: Response) => void res.json({ success: true });

function buildApp() {
  const app = express();
  configureTrustProxy(app);
  app.use(express.json());
  app.use('/auth', createAuthRateLimits());
  app.use(createAiRateLimit());
  app.post('/auth/login', (req, res) => {
    if (req.body.password === 'right') res.json({ success: true });
    else res.status(401).json({ success: false, error: 'Invalid credentials' });
  });
  app.post('/auth/register', ok);
  app.post('/auth/google', ok);
  app.post('/auth/forgot-password', ok);
  app.post('/auth/reset-password', ok);
  app.post('/cabinet/ai-lookup', ok);
  app.post('/cabinet/scan', ok);
  app.get('/cabinet', ok); // not an AI route
  app.get('/nutrition/search', ok);
  app.use('/img', createImageProxyRateLimit(), (_req, res) => void res.status(204).end());
  return app;
}

const token = (userId: string) => jwt.sign({ userId }, 'test-secret');
const ip = (n: number) => `203.0.113.${n}`;

describe('auth limits', () => {
  it('11th failed login from one IP+email is 429 with Retry-After; others unaffected', async () => {
    const app = buildApp();
    const login = (email: string, password: string, from = ip(1)) =>
      request(app).post('/auth/login').set('X-Forwarded-For', from).send({ email, password });
    for (let i = 0; i < 10; i++) expect((await login('a@x.com', 'bad')).status).toBe(401);
    const blocked = await login('A@x.com', 'bad'); // case-insensitive email hash
    expect(blocked.status).toBe(429);
    expect(blocked.headers['retry-after']).toBeDefined();
    expect(blocked.body.error).toBe('Too many requests, please try again later.');
    expect((await login('b@x.com', 'bad')).status).toBe(401); // other email, same IP
    expect((await login('a@x.com', 'bad', ip(2))).status).toBe(401); // same email, other IP
  });

  it('successful logins are not counted', async () => {
    const app = buildApp();
    for (let i = 0; i < 15; i++) {
      const res = await request(app).post('/auth/login').set('X-Forwarded-For', ip(3)).send({ email: 'ok@x.com', password: 'right' });
      expect(res.status).toBe(200);
    }
  });

  it('forgot-password: 6th request for one email/IP is 429', async () => {
    const app = buildApp();
    const f = () => request(app).post('/auth/forgot-password').set('X-Forwarded-For', ip(4)).send({ email: 'f@x.com' });
    for (let i = 0; i < 5; i++) expect((await f()).status).toBe(200);
    const res = await f();
    expect(res.status).toBe(429);
    expect(res.headers['retry-after']).toBeDefined();
  });

  it('forgot-password: a different email from the same IP has its own bucket', async () => {
    const app = buildApp();
    for (let i = 0; i < 6; i++) await request(app).post('/auth/forgot-password').set('X-Forwarded-For', ip(5)).send({ email: 'one@x.com' });
    expect((await request(app).post('/auth/forgot-password').set('X-Forwarded-For', ip(5)).send({ email: 'two@x.com' })).status).toBe(200);
  });

  it('reset-password: 6th request per IP is 429', async () => {
    const app = buildApp();
    const r = () => request(app).post('/auth/reset-password').set('X-Forwarded-For', ip(6)).send({ token: 't', password: 'x' });
    for (let i = 0; i < 5; i++) expect((await r()).status).toBe(200);
    expect((await r()).status).toBe(429);
  });

  it('register and google are limited per IP', async () => {
    const app = buildApp();
    for (let i = 0; i < 10; i++) {
      expect((await request(app).post('/auth/google').set('X-Forwarded-For', ip(7)).send({ idToken: 'x' })).status).toBe(200);
    }
    expect((await request(app).post('/auth/google').set('X-Forwarded-For', ip(7)).send({ idToken: 'x' })).status).toBe(429);
    for (let i = 0; i < 10; i++) {
      expect((await request(app).post('/auth/register').set('X-Forwarded-For', ip(8)).send({ email: 'r@x.com', password: 'longenough' })).status).toBe(200);
    }
    expect((await request(app).post('/auth/register').set('X-Forwarded-For', ip(8)).send({ email: 'r@x.com', password: 'longenough' })).status).toBe(429);
  });
});

describe('Gemini endpoint limits (per user)', () => {
  it('429 beyond the hourly cap, per user, with Retry-After', async () => {
    const app = buildApp();
    const call = (t: string) => request(app).post('/cabinet/ai-lookup').set('Authorization', `Bearer ${t}`).send({});
    const alice = token('alice');
    for (let i = 0; i < 3; i++) expect((await call(alice)).status).toBe(200);
    const blocked = await call(alice);
    expect(blocked.status).toBe(429);
    expect(blocked.headers['retry-after']).toBeDefined();
    expect((await call(token('bob'))).status).toBe(200);
  });

  it('GET AI endpoints share the standard bucket; image routes have a stricter one', async () => {
    const app = buildApp();
    const t = token('carol');
    for (let i = 0; i < 2; i++) {
      expect((await request(app).post('/cabinet/scan').set('Authorization', `Bearer ${t}`).send({})).status).toBe(200);
    }
    expect((await request(app).post('/cabinet/scan').set('Authorization', `Bearer ${t}`).send({})).status).toBe(429);
    for (let i = 0; i < 3; i++) {
      expect((await request(app).get('/nutrition/search').set('Authorization', `Bearer ${t}`)).status).toBe(200);
    }
    expect((await request(app).get('/nutrition/search').set('Authorization', `Bearer ${t}`)).status).toBe(429);
  });

  it('non-AI routes and unauthenticated/invalid tokens are never counted', async () => {
    const app = buildApp();
    const t = token('dave');
    for (let i = 0; i < 10; i++) expect((await request(app).get('/cabinet').set('Authorization', `Bearer ${t}`)).status).toBe(200);
    for (let i = 0; i < 10; i++) expect((await request(app).post('/cabinet/ai-lookup').set('Authorization', 'Bearer garbage').send({})).status).toBe(200);
    expect((await request(app).post('/cabinet/ai-lookup').send({})).status).toBe(200); // handler stub; real authenticate() would 401
    expect((await request(app).post('/cabinet/ai-lookup').set('Authorization', `Bearer ${t}`).send({})).status).toBe(200);
  });
});

describe('image proxy', () => {
  it('is limited per IP per minute and other IPs are unaffected', async () => {
    const app = buildApp();
    for (let i = 0; i < 3; i++) expect((await request(app).get('/img/image-proxy').set('X-Forwarded-For', ip(20))).status).toBe(204);
    const res = await request(app).get('/img/image-proxy').set('X-Forwarded-For', ip(20));
    expect(res.status).toBe(429);
    expect(res.headers['retry-after']).toBeDefined();
    expect((await request(app).get('/img/image-proxy').set('X-Forwarded-For', ip(21))).status).toBe(204);
  });
});

describe('configureTrustProxy', () => {
  const orig = process.env.TRUST_PROXY;
  afterEach(() => { if (orig === undefined) delete process.env.TRUST_PROXY; else process.env.TRUST_PROXY = orig; });
  it('defaults to 1 hop and honours TRUST_PROXY', () => {
    const app = express();
    delete process.env.TRUST_PROXY;
    configureTrustProxy(app);
    expect(app.get('trust proxy')).toBe(1);
    process.env.TRUST_PROXY = '2';
    configureTrustProxy(app);
    expect(app.get('trust proxy')).toBe(2);
    process.env.TRUST_PROXY = 'false';
    configureTrustProxy(app);
    expect(app.get('trust proxy')).toBe(false);
    process.env.TRUST_PROXY = 'loopback';
    configureTrustProxy(app);
    expect(app.get('trust proxy')).toBe('loopback');
  });
});

describe('MongoRateLimitStore', () => {
  beforeEach(() => jest.clearAllMocks());
  const store = () => {
    const s = new MongoRateLimitStore('t');
    s.init({ windowMs: 60_000 } as never);
    return s;
  };

  it('increments the open window, namespacing the key', async () => {
    const windowStart = new Date();
    mockFindOneAndUpdate.mockResolvedValue({ count: 4, windowStart });
    const res = await store().increment('k');
    expect(res.totalHits).toBe(4);
    expect(res.resetTime?.getTime()).toBe(windowStart.getTime() + 60_000);
    expect(mockFindOneAndUpdate.mock.calls[0][0].userId).toBe('t:k');
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it('opens a new window when none is active', async () => {
    mockFindOneAndUpdate.mockResolvedValue(null);
    mockCreate.mockResolvedValue({});
    const res = await store().increment('k');
    expect(res.totalHits).toBe(1);
    expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({ userId: 't:k', count: 1 }));
  });

  it('decrements and resets', async () => {
    mockFindOneAndUpdate.mockResolvedValue(null);
    await store().decrement('k');
    expect(mockFindOneAndUpdate.mock.calls[0][1]).toEqual({ $inc: { count: -1 } });
    await store().resetKey('k');
    expect(mockDeleteMany).toHaveBeenCalledWith({ userId: 't:k' });
  });

  it('rejects windows longer than the 1h collection TTL', () => {
    expect(() => new MongoRateLimitStore('t').init({ windowMs: 2 * 3600_000 } as never)).toThrow();
  });
});
