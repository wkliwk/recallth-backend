/** ReDoS / injection hardening: user text must never reach RegExp/$regex unescaped (#324). */
import express from 'express';
import request from 'supertest';
import { Types } from 'mongoose';
import { escapeRegex, parseSearchParam, MAX_SEARCH_LENGTH } from '../utils/escapeRegex';

jest.mock('@google/generative-ai', () => ({ GoogleGenerativeAI: jest.fn() }));

const mockCabinetFind = jest.fn();
jest.mock('../models/CabinetItem', () => ({
  CabinetItem: { find: (q: unknown) => ({ sort: () => ({ lean: () => mockCabinetFind(q) }) }) },
}));
jest.mock('../models/AiCache', () => ({
  getCached: jest.fn().mockResolvedValue(null),
  setCached: jest.fn(),
  deleteCached: jest.fn().mockResolvedValue(undefined),
}));

const mockUserFoodFind = jest.fn();
const mockFoodFindOne = jest.fn();
const mockFoodFind = jest.fn();
jest.mock('../models/UserFoodItem', () => ({
  UserFoodItem: {
    find: (q: unknown) => ({
      sort: () => ({ limit: () => ({ lean: () => mockUserFoodFind(q) }) }),
    }),
  },
}));
jest.mock('../models/FoodItem', () => ({
  FoodItem: {
    findOne: (q: unknown) => ({ lean: () => mockFoodFindOne(q) }),
    find: (q: unknown) => ({ sort: () => ({ limit: () => ({ lean: () => mockFoodFind(q) }) }) }),
  },
}));
jest.mock('../models/Nutrition', () => ({ MealEntry: {}, UserNutritionCategory: {}, UserNutritionCustomConfig: {} }));
jest.mock('../models/HealthProfile', () => ({ HealthProfile: {} }));
jest.mock('../models/FoodImageCache', () => ({ FoodImageCache: {} }));
jest.mock('../services/wholeFoodsRef', () => ({ wholeFoodsLookup: jest.fn() }));
jest.mock('../services/offLookup', () => ({ offLookup: jest.fn() }));
jest.mock('../services/communityContribution', () => ({ contributeToCommDB: jest.fn() }));

const mockAggregate = jest.fn();
const mockCount = jest.fn();
jest.mock('../models/Conversation', () => ({
  Conversation: { aggregate: (p: unknown) => mockAggregate(p), countDocuments: () => mockCount() },
}));
jest.mock('../models/CabinetChangeLog', () => ({ CabinetChangeLog: {} }));
jest.mock('../middleware/auth', () => ({
  authenticate: (req: { userId?: string }, _res: unknown, next: () => void) => {
    req.userId = '507f1f77bcf86cd799439011';
    next();
  },
}));

import cabinetRouter from '../routes/cabinet';
import nutritionRouter from '../routes/nutrition';
import historyRouter from '../routes/history';

const app = express();
app.use(express.json());
app.use((req, _res, next) => {
  (req as unknown as { userId: string }).userId = new Types.ObjectId().toString();
  next();
});
app.use('/cabinet', cabinetRouter);
app.use('/nutrition', nutritionRouter);
app.use('/history', historyRouter);

const REDOS = '(a+)+$';
const LONG = 'a'.repeat(MAX_SEARCH_LENGTH + 1);

beforeEach(() => {
  jest.clearAllMocks();
  mockCabinetFind.mockResolvedValue([]);
  mockUserFoodFind.mockResolvedValue([]);
  mockFoodFindOne.mockResolvedValue(null);
  mockFoodFind.mockResolvedValue([]);
  mockAggregate.mockResolvedValue([]);
  mockCount.mockResolvedValue(0);
});

describe('escapeRegex', () => {
  it('escapes every metacharacter so the pattern matches literally', () => {
    for (const s of [REDOS, '[', '.*', '\\', 'a|b', '^$', '(?=x)', '{1,2}']) {
      const re = new RegExp(escapeRegex(s), 'i');
      expect(re.test(s)).toBe(true);
    }
    expect(escapeRegex('[')).toBe('\\[');
  });

  it('a backtracking payload is not executed as a pattern', () => {
    const re = new RegExp(escapeRegex(REDOS), 'i');
    const start = Date.now();
    expect(re.test('a'.repeat(40) + '!')).toBe(false);
    expect(Date.now() - start).toBeLessThan(100);
  });
});

describe('parseSearchParam', () => {
  it('accepts and trims strings', () => {
    expect(parseSearchParam('  hi ')).toEqual({ ok: true, value: 'hi' });
  });
  it('rejects arrays, objects and over-long strings', () => {
    expect(parseSearchParam(['a', 'b']).ok).toBe(false);
    expect(parseSearchParam({ $ne: 1 }).ok).toBe(false);
    expect(parseSearchParam(LONG).ok).toBe(false);
    expect(parseSearchParam('a'.repeat(MAX_SEARCH_LENGTH)).ok).toBe(true);
  });
});

describe('GET /cabinet?search=', () => {
  it('escapes a ReDoS payload and answers fast', async () => {
    const start = Date.now();
    const res = await request(app).get('/cabinet').query({ search: REDOS });
    expect(res.status).toBe(200);
    expect(Date.now() - start).toBeLessThan(100);
    const regex = mockCabinetFind.mock.calls[0][0].$or[0].name as RegExp;
    expect(regex.source).toBe(escapeRegex(REDOS));
  });
  it('does not 500 on an invalid pattern', async () => {
    expect((await request(app).get('/cabinet').query({ search: '[' })).status).toBe(200);
  });
  it('400 on over-long or repeated search', async () => {
    expect((await request(app).get('/cabinet').query({ search: LONG })).status).toBe(400);
    expect((await request(app).get('/cabinet?search=a&search=b')).status).toBe(400);
    expect(mockCabinetFind).not.toHaveBeenCalled();
  });
});

describe('nutrition searches', () => {
  it('GET /nutrition/search escapes q', async () => {
    mockFoodFindOne.mockResolvedValueOnce({
      _id: new Types.ObjectId(), name: 'x', per100g: { calories: 1, protein: 1, carbs: 1, fat: 1 },
      contributionCount: 0, status: 'active',
    });
    const res = await request(app).get('/nutrition/search').query({ q: REDOS });
    expect(res.status).toBe(200);
    expect(mockUserFoodFind.mock.calls[0][0].name.$regex).toBe(escapeRegex(REDOS));
    expect(mockFoodFindOne.mock.calls[0][0].$or[0].name.$regex).toBe(escapeRegex(REDOS));
  });
  it('GET /nutrition/food-db/search escapes q', async () => {
    const res = await request(app).get('/nutrition/food-db/search').query({ q: '[' });
    expect(res.status).toBe(200);
    expect(mockFoodFind.mock.calls[0][0].$or[0].name.$regex).toBe('\\[');
  });
  it('GET /nutrition/library/search escapes q', async () => {
    const res = await request(app).get('/nutrition/library/search').query({ q: REDOS });
    expect(res.status).toBe(200);
    expect(mockUserFoodFind.mock.calls[0][0].name.$regex).toBe(escapeRegex(REDOS));
  });
  it.each(['/nutrition/search', '/nutrition/food-db/search', '/nutrition/library/search'])(
    '%s returns 400 for over-long or repeated q',
    async (path) => {
      expect((await request(app).get(path).query({ q: LONG })).status).toBe(400);
      expect((await request(app).get(`${path}?q=a&q=b`)).status).toBe(400);
    }
  );
});

describe('GET /history/conversations/search', () => {
  it('escapes q in both the match regex and $regexMatch', async () => {
    const res = await request(app).get('/history/conversations/search').query({ q: REDOS });
    expect(res.status).toBe(200);
    const pipeline = mockAggregate.mock.calls[0][0];
    const re = pipeline[0].$match['messages.content'] as RegExp;
    expect(re.source).toBe(escapeRegex(REDOS));
    const regexMatch = JSON.stringify(pipeline);
    expect(regexMatch).toContain(JSON.stringify(escapeRegex(REDOS)));
    expect(regexMatch).not.toContain(`"regex":${JSON.stringify(REDOS)}`);
  });
  it('400 for over-long or repeated q', async () => {
    expect((await request(app).get('/history/conversations/search').query({ q: LONG })).status).toBe(400);
    expect((await request(app).get('/history/conversations/search?q=a&q=b')).status).toBe(400);
  });
});
