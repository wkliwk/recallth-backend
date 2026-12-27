/** authenticate (#321): token must belong to an existing user and post-date passwordChangedAt. */
import express from 'express';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { Types } from 'mongoose';

process.env.JWT_SECRET = 'x'.repeat(40);

type UserRow = { _id: string; passwordChangedAt?: Date };
let users: UserRow[] = [];
let dbError: Error | null = null;
const mockFindById = jest.fn();
const mockSelect = jest.fn();

jest.mock('../models/User', () => ({
  User: {
    findById: (...a: unknown[]) => {
      mockFindById(...a);
      return {
        select: (...s: unknown[]) => {
          mockSelect(...s);
          return {
            lean: async () => {
              if (dbError) throw dbError;
              return users.find((u) => u._id === String(a[0])) ?? null;
            },
          };
        },
      };
    },
  },
}));

import { authenticate, invalidateAuthCache, AuthRequest, AUTH_CACHE_TTL_MS } from '../middleware/auth';

const app = express();
app.get('/protected', authenticate, (req: AuthRequest, res) => {
  res.json({ userId: req.userId });
});

const ID = new Types.ObjectId().toString();
const sign = (userId: string, iatSec?: number, opts: jwt.SignOptions = {}): string =>
  jwt.sign(iatSec === undefined ? { userId } : { userId, iat: iatSec }, process.env.JWT_SECRET as string, {
    expiresIn: '30d',
    ...opts,
  });
const get = (token: string) => request(app).get('/protected').set('Authorization', `Bearer ${token}`);
const nowSec = (): number => Math.floor(Date.now() / 1000);

beforeEach(() => {
  users = [{ _id: ID }];
  dbError = null;
  mockFindById.mockClear();
  mockSelect.mockClear();
  invalidateAuthCache();
});

describe('authenticate', () => {
  it('accepts a normal token for an existing user', async () => {
    const res = await get(sign(ID));
    expect(res.status).toBe(200);
    expect(res.body.userId).toBe(ID);
  });

  it('401 without a bearer token', async () => {
    expect((await request(app).get('/protected')).status).toBe(401);
  });

  it('401 for a deleted user token', async () => {
    users = [];
    const res = await get(sign(ID));
    expect(res.status).toBe(401);
    expect(res.body.success).toBe(false);
  });

  it('401 for a token issued before passwordChangedAt', async () => {
    users = [{ _id: ID, passwordChangedAt: new Date() }];
    const res = await get(sign(ID, nowSec() - 3600));
    expect(res.status).toBe(401);
  });

  it('accepts a token issued after passwordChangedAt, and in the same second', async () => {
    users = [{ _id: ID, passwordChangedAt: new Date(Date.now() - 3600_000) }];
    expect((await get(sign(ID, nowSec()))).status).toBe(200);
    invalidateAuthCache();
    users = [{ _id: ID, passwordChangedAt: new Date() }]; // changed this very second
    expect((await get(sign(ID, nowSec()))).status).toBe(200);
  });

  it('uses ONE indexed query by _id selecting only _id and passwordChangedAt', async () => {
    await get(sign(ID));
    expect(mockFindById).toHaveBeenCalledTimes(1);
    expect(mockFindById).toHaveBeenCalledWith(ID);
    expect(mockSelect).toHaveBeenCalledWith('_id passwordChangedAt');
  });

  it('caches the lookup (no DB query on the second request)', async () => {
    await get(sign(ID));
    await get(sign(ID));
    expect(mockFindById).toHaveBeenCalledTimes(1);
  });

  it('re-queries after the TTL expires', async () => {
    const realNow = Date.now;
    const t0 = realNow();
    const spy = jest.spyOn(Date, 'now').mockReturnValue(t0);
    await get(sign(ID));
    spy.mockReturnValue(t0 + AUTH_CACHE_TTL_MS + 1);
    users = [];
    const res = await get(sign(ID));
    expect(mockFindById).toHaveBeenCalledTimes(2);
    expect(res.status).toBe(401);
    spy.mockRestore();
  });

  it('invalidateAuthCache(userId) makes deletion take effect immediately', async () => {
    expect((await get(sign(ID))).status).toBe(200);
    users = [];
    expect((await get(sign(ID))).status).toBe(200); // still cached
    invalidateAuthCache(ID);
    expect((await get(sign(ID))).status).toBe(401);
  });

  it('does not cache negative results (deleted user is re-checked)', async () => {
    users = [];
    await get(sign(ID));
    await get(sign(ID));
    expect(mockFindById).toHaveBeenCalledTimes(2);
  });

  it('401 for a malformed userId without querying the DB', async () => {
    const res = await get(sign('not-an-object-id'));
    expect(res.status).toBe(401);
    expect(mockFindById).not.toHaveBeenCalled();
  });

  it('401 for a token signed with a different algorithm (HS256 pinned)', async () => {
    const res = await get(sign(ID, undefined, { algorithm: 'HS512' }));
    expect(res.status).toBe(401);
  });

  it('401 for an expired or tampered token', async () => {
    expect((await get(sign(ID, nowSec() - 7200, { expiresIn: '1s' }))).status).toBe(401);
    expect((await get(sign(ID) + 'x')).status).toBe(401);
  });

  it('fails closed (500, not access) when the user lookup errors', async () => {
    dbError = new Error('db down');
    const res = await get(sign(ID));
    expect(res.status).toBe(500);
  });

  it('logs only a summarized error (never the raw error object) when lookup fails', async () => {
    const spy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    dbError = new Error('db down');
    await get(sign(ID));
    expect(spy).toHaveBeenCalledWith('authenticate: user lookup failed', 'Error: db down');
    spy.mockRestore();
  });
});
