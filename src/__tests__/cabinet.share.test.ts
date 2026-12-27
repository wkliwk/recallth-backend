/** #329: share links use 128-bit tokens, expire, can be revoked by the owner only. */
import express from 'express';
import request from 'supertest';

const OWNER = '507f1f77bcf86cd799439011';
const OTHER = '507f1f77bcf86cd799439022';

interface Doc { token: string; userId: { toString(): string }; expiresAt?: Date; revokedAt?: Date | null }
const store: Doc[] = [];

// Minimal in-memory model honouring the query shapes used by the routes.
const matches = (d: Doc, q: Record<string, unknown>): boolean => {
  if (q.token !== undefined && d.token !== q.token) return false;
  if (q.userId !== undefined && d.userId.toString() !== String(q.userId)) return false;
  if ('revokedAt' in q && q.revokedAt === null && d.revokedAt != null) return false;
  const exp = q.expiresAt as { $gt?: Date } | undefined;
  if (exp?.$gt && !(d.expiresAt && d.expiresAt > exp.$gt)) return false;
  return true;
};
jest.mock('../models/SharedStack', () => ({
  SHARE_DEFAULT_DAYS: 30,
  SHARE_MAX_DAYS: 90,
  SharedStack: {
    create: async (d: Doc) => { store.push({ revokedAt: null, ...d }); return d; },
    findOne: (q: Record<string, unknown>) => ({ lean: async () => store.find((d) => matches(d, q)) ?? null }),
    findOneAndUpdate: async (q: Record<string, unknown>, u: { $set: { revokedAt: Date } }) => {
      const d = store.find((x) => matches(x, q));
      if (!d) return null;
      d.revokedAt = u.$set.revokedAt;
      return d;
    },
  },
}));
const mockItemsFind = jest.fn();
jest.mock('../models/CabinetItem', () => ({
  CabinetItem: { find: (...a: unknown[]) => mockItemsFind(...a) },
}));

import cabinetRouter from '../routes/cabinet';
import { SharedStack } from '../models/SharedStack';

let currentUser = OWNER;
const app = express();
app.use(express.json());
app.use((req, _res, next) => {
  (req as unknown as { userId: string }).userId = currentUser;
  next();
});
app.use('/cabinet', cabinetRouter);

beforeEach(() => {
  jest.clearAllMocks();
  store.length = 0;
  currentUser = OWNER;
  mockItemsFind.mockReturnValue({
    select: () => ({ lean: () => Promise.resolve([{ name: 'Zinc', type: 'supplement' }]) }),
  });
});

const DAY = 24 * 60 * 60 * 1000;

describe('create', () => {
  it('issues a 128-bit hex token expiring in 30 days by default', async () => {
    const res = await request(app).post('/cabinet/share').send({});
    expect(res.status).toBe(201);
    expect(res.body.data.token).toMatch(/^[0-9a-f]{32}$/);
    const ms = new Date(res.body.data.expiresAt).getTime() - Date.now();
    expect(ms).toBeGreaterThan(29.9 * DAY);
    expect(ms).toBeLessThanOrEqual(30 * DAY);
    expect(store[0].expiresAt).toBeInstanceOf(Date);
  });

  it('tokens are unique', async () => {
    const a = await request(app).post('/cabinet/share').send({});
    const b = await request(app).post('/cabinet/share').send({});
    expect(a.body.data.token).not.toBe(b.body.data.token);
  });

  it.each([0, 91, 1.5, '7', -1])('rejects expiresInDays=%j', async (v) => {
    const res = await request(app).post('/cabinet/share').send({ expiresInDays: v });
    expect(res.status).toBe(400);
    expect(store).toHaveLength(0);
  });

  it('honours a valid expiresInDays', async () => {
    const res = await request(app).post('/cabinet/share').send({ expiresInDays: 7 });
    expect(res.status).toBe(201);
    const ms = new Date(res.body.data.expiresAt).getTime() - Date.now();
    expect(ms).toBeLessThanOrEqual(7 * DAY);
  });
});

describe('view', () => {
  it('returns items for a live link', async () => {
    const { body } = await request(app).post('/cabinet/share').send({});
    const res = await request(app).get(`/cabinet/shared/${body.data.token}`);
    expect(res.status).toBe(200);
    expect(res.body.data.items).toHaveLength(1);
  });

  it('404s an expired link', async () => {
    const { body } = await request(app).post('/cabinet/share').send({});
    store[0].expiresAt = new Date(Date.now() - 1000);
    const res = await request(app).get(`/cabinet/shared/${body.data.token}`);
    expect(res.status).toBe(404);
    expect(mockItemsFind).not.toHaveBeenCalled();
  });

  it('404s a legacy link that has no expiresAt', async () => {
    store.push({ token: 'abcdef123456', userId: { toString: () => OWNER }, revokedAt: null });
    const res = await request(app).get('/cabinet/shared/abcdef123456');
    expect(res.status).toBe(404);
  });

  it('404s an unknown token', async () => {
    expect((await request(app).get('/cabinet/shared/nope')).status).toBe(404);
  });
});

describe('revoke', () => {
  it('owner revokes and the link then 404s', async () => {
    const { body } = await request(app).post('/cabinet/share').send({});
    const del = await request(app).delete(`/cabinet/share/${body.data.token}`);
    expect(del.status).toBe(200);
    expect((await request(app).get(`/cabinet/shared/${body.data.token}`)).status).toBe(404);
  });

  it('another user cannot revoke (404) and the link keeps working', async () => {
    const { body } = await request(app).post('/cabinet/share').send({});
    currentUser = OTHER;
    const del = await request(app).delete(`/cabinet/share/${body.data.token}`);
    expect(del.status).toBe(404);
    expect((await request(app).get(`/cabinet/shared/${body.data.token}`)).status).toBe(200);
  });

  it('revoking twice or an unknown token is 404', async () => {
    const { body } = await request(app).post('/cabinet/share').send({});
    await request(app).delete(`/cabinet/share/${body.data.token}`);
    expect((await request(app).delete(`/cabinet/share/${body.data.token}`)).status).toBe(404);
    expect((await request(app).delete('/cabinet/share/unknown')).status).toBe(404);
  });
});

describe('error logging privacy', () => {
  it('logs only a summarized error (never the raw error object) when a share lookup fails', async () => {
    const spy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const find = jest.spyOn(SharedStack, 'findOne').mockImplementationOnce(() => { throw new Error('db down'); });
    const res = await request(app).get('/cabinet/shared/sometoken');
    expect(res.status).toBe(500);
    expect(spy).toHaveBeenCalledWith('[GET /cabinet/shared/:token]', 'Error: db down');
    find.mockRestore();
    spy.mockRestore();
  });
});
