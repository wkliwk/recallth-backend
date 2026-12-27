/**
 * POST /auth/reset-password (#319 operator injection, #320 wrong field name).
 * No MongoDB: User / PasswordResetToken are replaced by a tiny in-memory fake that
 * implements only the query shapes the route uses, and REJECTS any non-string filter
 * value (like a real operator would match too much), so injection shows up as a failure.
 */
import express from 'express';
import request from 'supertest';
import * as crypto from 'crypto';

type TokenDoc = { _id: string; userId: string; token: string; expiresAt: Date };
type UserDoc = { _id: string; email: string; passwordHash?: string; passwordChangedAt?: Date };

const store: { tokens: TokenDoc[]; users: UserDoc[]; tokenQueries: unknown[] } = {
  tokens: [],
  users: [],
  tokenQueries: [],
};

jest.mock('../models/PasswordResetToken', () => ({
  PasswordResetToken: {
    findOneAndDelete: jest.fn(async (filter: { token: { $in: unknown[] }; expiresAt: { $gt: Date } }) => {
      store.tokenQueries.push(filter);
      const candidates = filter.token.$in;
      if (!Array.isArray(candidates) || !candidates.every((c) => typeof c === 'string')) {
        // an operator object here would match any token on a real DB
        const hit = store.tokens.shift();
        return hit ?? null;
      }
      const idx = store.tokens.findIndex(
        (t) => candidates.includes(t.token) && t.expiresAt > filter.expiresAt.$gt
      );
      if (idx === -1) return null;
      return store.tokens.splice(idx, 1)[0];
    }),
    deleteMany: jest.fn(async () => undefined),
    create: jest.fn(async (doc: Omit<TokenDoc, '_id'>) => {
      store.tokens.push({ _id: crypto.randomUUID(), ...doc });
    }),
  },
}));

jest.mock('../models/User', () => ({
  User: {
    findOne: jest.fn((f: { email: string }) => {
      const found = store.users.find((u) => u.email === f.email) ?? null;
      return Object.assign(Promise.resolve(found), { lean: async () => found });
    }),
    findById: jest.fn(),
    findOneAndUpdate: jest.fn(
      async (f: { _id: string }, update: { $set: { passwordHash: string; passwordChangedAt: Date } }) => {
        const u = store.users.find((x) => x._id === f._id);
        if (!u) return null;
        Object.assign(u, update.$set);
        return u;
      }
    ),
    findByIdAndUpdate: jest.fn(async () => null), // the old, broken write path
    create: jest.fn(),
  },
}));
jest.mock('resend', () => ({ Resend: jest.fn() }));

import bcrypt from 'bcrypt';
import authRouter from '../routes/auth';
import { PasswordResetToken } from '../models/PasswordResetToken';

const app = express();
app.use(express.json());
app.use('/auth', authRouter);

const sha = (s: string) => 'sha256:' + crypto.createHash('sha256').update(s).digest('hex');
const RAW = 'a'.repeat(64);
const future = () => new Date(Date.now() + 3600_000);

beforeAll(() => {
  process.env.JWT_SECRET = 'test-secret';
});

beforeEach(async () => {
  store.tokens = [];
  store.tokenQueries = [];
  store.users = [{ _id: 'u1', email: 'a@b.co', passwordHash: await bcrypt.hash('oldpassword1', 4) }];
  store.tokens.push({ _id: 't1', userId: 'u1', token: sha(RAW), expiresAt: future() });
  jest.clearAllMocks();
});

describe('input validation (#319)', () => {
  const bad: Array<[string, unknown]> = [
    ['object operator', { $ne: null }],
    ['$gt operator', { $gt: '' }],
    ['array', [RAW]],
    ['number', 12345],
    ['null', null],
    ['boolean', true],
    ['wrong length', 'abc'],
    ['non-hex 64', 'z'.repeat(64)],
    ['uppercase hex', 'A'.repeat(64)],
  ];
  it.each(bad)('rejects %s token with 400 and runs no query', async (_n, token) => {
    const res = await request(app).post('/auth/reset-password').send({ token, password: 'newpassword1' });
    expect(res.status).toBe(400);
    expect(PasswordResetToken.findOneAndDelete).not.toHaveBeenCalled();
    expect(store.tokens).toHaveLength(1);
  });

  it.each([
    ['too short', 'short'],
    ['too long (>72 bytes)', 'x'.repeat(73)],
    ['multibyte over 72 bytes', '密'.repeat(25)],
    ['object', { $ne: null }],
    ['array', ['newpassword1']],
  ])('rejects password %s', async (_n, password) => {
    const res = await request(app).post('/auth/reset-password').send({ token: RAW, password });
    expect(res.status).toBe(400);
    expect(PasswordResetToken.findOneAndDelete).not.toHaveBeenCalled();
    expect(store.tokens).toHaveLength(1);
  });
});

describe('reset behaviour (#320)', () => {
  it('writes passwordHash so the new password works and the old one fails', async () => {
    const res = await request(app).post('/auth/reset-password').send({ token: RAW, password: 'brandnewpass1' });
    expect(res.status).toBe(200);
    const u = store.users[0];
    expect(await bcrypt.compare('brandnewpass1', u.passwordHash!)).toBe(true);
    expect(await bcrypt.compare('oldpassword1', u.passwordHash!)).toBe(false);
    expect(u.passwordChangedAt).toBeInstanceOf(Date);

    const ok = await request(app).post('/auth/login').send({ email: 'a@b.co', password: 'brandnewpass1' });
    expect(ok.status).toBe(200);
    const old = await request(app).post('/auth/login').send({ email: 'a@b.co', password: 'oldpassword1' });
    expect(old.status).toBe(401);
  });

  it('stores bcrypt cost 12', async () => {
    await request(app).post('/auth/reset-password').send({ token: RAW, password: 'brandnewpass1' });
    expect(store.users[0].passwordHash!.startsWith('$2b$12$')).toBe(true);
  });

  it('token is single use', async () => {
    const a = await request(app).post('/auth/reset-password').send({ token: RAW, password: 'brandnewpass1' });
    const b = await request(app).post('/auth/reset-password').send({ token: RAW, password: 'otherpassword2' });
    expect(a.status).toBe(200);
    expect(b.status).toBe(400);
    expect(await bcrypt.compare('brandnewpass1', store.users[0].passwordHash!)).toBe(true);
  });

  it('rejects expired token and leaves password alone', async () => {
    store.tokens[0].expiresAt = new Date(Date.now() - 1000);
    const before = store.users[0].passwordHash;
    const res = await request(app).post('/auth/reset-password').send({ token: RAW, password: 'brandnewpass1' });
    expect(res.status).toBe(400);
    expect(store.users[0].passwordHash).toBe(before);
  });

  it('unknown and expired tokens give the identical response', async () => {
    const unknown = await request(app).post('/auth/reset-password').send({ token: 'b'.repeat(64), password: 'brandnewpass1' });
    store.tokens[0].expiresAt = new Date(Date.now() - 1000);
    const expired = await request(app).post('/auth/reset-password').send({ token: RAW, password: 'brandnewpass1' });
    expect(unknown.status).toBe(expired.status);
    expect(unknown.body).toEqual(expired.body);
  });

  it('does not match a stored hash submitted as the raw token', async () => {
    const stored = store.tokens[0].token; // "sha256:<hex>" is never a valid 64-hex input
    const res = await request(app).post('/auth/reset-password').send({ token: stored, password: 'brandnewpass1' });
    expect(res.status).toBe(400);
    expect(store.tokens).toHaveLength(1);
  });

  it('still accepts a legacy plaintext token for its remaining TTL, then consumes it', async () => {
    const legacy = 'c'.repeat(64);
    store.tokens = [{ _id: 't2', userId: 'u1', token: legacy, expiresAt: future() }];
    const res = await request(app).post('/auth/reset-password').send({ token: legacy, password: 'brandnewpass1' });
    expect(res.status).toBe(200);
    expect(store.tokens).toHaveLength(0);
  });

  it('returns 400 when the user no longer exists', async () => {
    store.users = [];
    const res = await request(app).post('/auth/reset-password').send({ token: RAW, password: 'brandnewpass1' });
    expect(res.status).toBe(400);
  });
});

describe('forgot-password stores only a hash', () => {
  it('persists sha256 of the emailed token, never the raw value', async () => {
    store.tokens = [];
    process.env.RESEND_API_KEY = '';
    const res = await request(app).post('/auth/forgot-password').send({ email: 'a@b.co' });
    expect(res.status).toBe(200);
    expect(store.tokens).toHaveLength(1);
    expect(store.tokens[0].token).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it('rejects non-string email', async () => {
    const res = await request(app).post('/auth/forgot-password').send({ email: { $ne: null } });
    expect(res.status).toBe(400);
  });
});

describe('login/register type checks', () => {
  it('login with object email/password returns 400', async () => {
    const res = await request(app).post('/auth/login').send({ email: { $ne: null }, password: { $ne: null } });
    expect(res.status).toBe(400);
  });
  it('register with object email returns 400', async () => {
    const res = await request(app).post('/auth/register').send({ email: { $ne: null }, password: 'password123' });
    expect(res.status).toBe(400);
  });
});
