/**
 * #328: reaction-insights and export/pdf resolve item names only from the caller's items.
 */
import express from 'express';
import request from 'supertest';

const USER = '507f1f77bcf86cd799439011';
const FOREIGN_ITEM = '507f1f77bcf86cd7994390bb';

const mockCabinetFind = jest.fn();
jest.mock('../models/CabinetItem', () => ({
  CabinetItem: { find: (...a: unknown[]) => mockCabinetFind(...a) },
}));
const mockSideFind = jest.fn();
jest.mock('../models/SideEffect', () => ({
  SideEffect: { find: (...a: unknown[]) => mockSideFind(...a) },
}));
jest.mock('../models/HealthProfile', () => ({
  HealthProfile: { findOne: () => ({ lean: () => Promise.resolve(null) }) },
}));
jest.mock('../services/interactionChecker', () => ({ checkCabinetInteractions: jest.fn().mockResolvedValue([]) }));

import exportRouter from '../routes/export';

const app = express();
app.use((req, _res, next) => {
  (req as unknown as { userId: string }).userId = USER;
  next();
});
app.use('/export', exportRouter);

it('export/pdf item-name lookup includes userId and omits foreign names', async () => {
  const effect = { cabinetItemId: { toString: () => FOREIGN_ITEM }, symptom: 'rash', rating: 3, date: new Date() };
  mockSideFind.mockReturnValue({ sort: () => ({ limit: () => ({ lean: () => Promise.resolve([effect]) }) }) });
  mockCabinetFind.mockImplementation((filter: { userId?: unknown; _id?: unknown }) => {
    const chain = { sort: () => chain, lean: () => Promise.resolve(filter.userId ? [] : [{ _id: FOREIGN_ITEM, name: 'VICTIM-SECRET' }]) };
    return chain;
  });
  const res = await request(app).get('/export/pdf').buffer(true).parse((r, cb) => {
    const chunks: Buffer[] = [];
    r.on('data', (c: Buffer) => chunks.push(c));
    r.on('end', () => cb(null, Buffer.concat(chunks)));
  });
  expect(res.status).toBe(200);
  for (const call of mockCabinetFind.mock.calls) {
    expect((call[0] as { userId?: unknown }).userId).toBeDefined();
  }
});
