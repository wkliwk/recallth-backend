/** #328: reaction-insights resolves item names only from the caller's own cabinet items. */
import express from 'express';
import request from 'supertest';

const USER = '507f1f77bcf86cd799439011';
const FOREIGN_ITEM = '507f1f77bcf86cd7994390bb';

const mockGenerateContent = jest.fn();
jest.mock('@google/generative-ai', () => ({
  GoogleGenerativeAI: jest.fn().mockImplementation(() => ({
    getGenerativeModel: jest.fn().mockReturnValue({ generateContent: (...a: unknown[]) => mockGenerateContent(...a) }),
  })),
}));
const mockCabinetFind = jest.fn();
jest.mock('../models/CabinetItem', () => ({
  CabinetItem: { find: (...a: unknown[]) => mockCabinetFind(...a) },
}));
const mockSideFind = jest.fn();
jest.mock('../models/SideEffect', () => ({
  SideEffect: { find: (...a: unknown[]) => mockSideFind(...a) },
}));
jest.mock('../models/AiCache', () => ({
  getCached: jest.fn().mockResolvedValue(null),
  setCached: jest.fn(),
  deleteCached: jest.fn().mockResolvedValue(undefined),
}));

process.env.GOOGLE_GEMINI_API_KEY = 'test-key';
import cabinetRouter from '../routes/cabinet';

const app = express();
app.use(express.json());
app.use((req, _res, next) => {
  (req as unknown as { userId: string }).userId = USER;
  next();
});
app.use('/cabinet', cabinetRouter);

it('item lookup is filtered by userId and a foreign item name never reaches the prompt', async () => {
  const log = (d: string) => ({
    cabinetItemId: { toString: () => FOREIGN_ITEM },
    symptom: 'rash',
    rating: 3,
    date: new Date(d),
  });
  mockSideFind.mockReturnValue({ lean: () => Promise.resolve([log('2026-01-01'), log('2026-01-02')]) });
  mockCabinetFind.mockImplementation((filter: { userId?: unknown }) => ({
    lean: () => Promise.resolve(filter.userId ? [] : [{ _id: FOREIGN_ITEM, name: 'VICTIM-SECRET' }]),
  }));
  mockGenerateContent.mockResolvedValue({
    response: { text: () => '[]', usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 }, candidates: [] },
  });

  const res = await request(app).get('/cabinet/reaction-insights');

  expect(res.status).toBe(200);
  expect((mockCabinetFind.mock.calls[0][0] as { userId?: unknown }).userId).toBeDefined();
  const prompt = String(mockGenerateContent.mock.calls[0][0]);
  expect(prompt).not.toContain('VICTIM-SECRET');
  expect(prompt).toContain('Unknown supplement');
});
