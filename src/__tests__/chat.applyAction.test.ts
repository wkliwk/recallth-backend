/** #327: /chat/apply-action allow-lists profile paths and validates action indices. */
import express from 'express';
import request from 'supertest';

const USER = '507f1f77bcf86cd799439011';
const CONVO = '507f1f77bcf86cd7994390cc';

const mockProfileUpdate = jest.fn();
jest.mock('../models/HealthProfile', () => ({
  HealthProfile: { findOneAndUpdate: (...a: unknown[]) => mockProfileUpdate(...a) },
}));
const mockConvoFindOne = jest.fn();
const mockConvoUpdate = jest.fn();
jest.mock('../models/Conversation', () => ({
  Conversation: {
    findOne: (...a: unknown[]) => mockConvoFindOne(...a),
    updateOne: (...a: unknown[]) => mockConvoUpdate(...a),
  },
}));
const mockCabinetFindOne = jest.fn();
const mockCabinetCreate = jest.fn();
jest.mock('../models/CabinetItem', () => ({
  CabinetItem: {
    findOne: (...a: unknown[]) => mockCabinetFindOne(...a),
    create: (...a: unknown[]) => mockCabinetCreate(...a),
  },
}));
jest.mock('../models/ExerciseSession', () => ({ ExerciseSession: {} }));
jest.mock('../services/chatService', () => ({ processChat: jest.fn(), checkRateLimit: jest.fn() }));
jest.mock('../middleware/auth', () => ({
  authenticate: (req: { userId?: string }, _res: unknown, next: () => void) => {
    req.userId = '507f1f77bcf86cd799439011';
    next();
  },
}));

import chatRouter from '../routes/chat';

const app = express();
app.use(express.json());
app.use('/chat', chatRouter);

const post = (body: Record<string, unknown>) => request(app).post('/chat/apply-action').send(body);

beforeEach(() => {
  jest.clearAllMocks();
  mockProfileUpdate.mockResolvedValue({});
  mockConvoUpdate.mockResolvedValue({});
  mockConvoFindOne.mockReturnValue({
    lean: () => Promise.resolve({ messages: [{ actions: [{ type: 'save_profile' }, { type: 'save_profile' }] }] }),
  });
  mockCabinetFindOne.mockResolvedValue(null);
  mockCabinetCreate.mockResolvedValue({ _id: 'item1' });
});

describe('save_profile allow-list', () => {
  it.each([
    [{ userId: '507f1f77bcf86cd799439099' }],
    [{ changeHistory: [] }],
    [{ 'changeHistory.0.field': 'x' }],
    [{ $where: '1' }],
    [{ 'body.$[]': 1 }],
    [{ 'bloodwork.hba1c': 5 }],
    [{ 'body.height': 180, _id: 'x' }],
    [{ __proto__x: 1 }],
  ])('rejects %j with 400 and writes nothing', async (data) => {
    const res = await post({ type: 'save_profile', data });
    expect(res.status).toBe(400);
    expect(mockProfileUpdate).not.toHaveBeenCalled();
  });

  it('rejects invalid value types', async () => {
    for (const data of [
      { 'body.height': { $gt: 1 } },
      { 'body.weight': 'abc' },
      { 'body.height': 99999 },
      { 'body.sex': 'alien' },
      { 'diet.allergies': [{ a: 1 }] },
      { 'goals.primary': [{ name: 'x', evil: 1 }] },
      { 'sleep.quality': 5 },
    ]) {
      const res = await post({ type: 'save_profile', data });
      expect(res.status).toBe(400);
    }
    expect(mockProfileUpdate).not.toHaveBeenCalled();
  });

  it('rejects non-object data', async () => {
    expect((await post({ type: 'save_profile', data: ['a'] })).status).toBe(400);
    expect((await post({ type: 'save_profile', data: 'body.height' })).status).toBe(400);
  });

  it('still applies legitimate chat actions (height, weight, goals, enums, numeric strings)', async () => {
    const res = await post({
      type: 'save_profile',
      data: {
        'body.height': '185cm',
        'body.weight': 78,
        'body.sex': 'Male',
        'exercise.type': ['running'],
        'exercise.frequency': '3x per week',
        'goals.primary': ['muscle gain', { name: 'sleep', emoji: 'z' }],
        'diet.dietType': null,
      },
    });
    expect(res.status).toBe(200);
    const set = (mockProfileUpdate.mock.calls[0][1] as { $set: Record<string, unknown> }).$set;
    expect(set).toEqual({
      'body.height': 185,
      'body.weight': 78,
      'body.sex': 'male',
      'exercise.type': ['running'],
      'exercise.frequency': '3x per week',
      'goals.primary': ['muscle gain', { name: 'sleep', emoji: 'z' }],
    });
  });
});

describe('messageIndex / actionIndex validation', () => {
  const data = { 'body.weight': 70 };

  it.each([
    ['0.content', 0],
    [0, '0.content'],
    [-1, 0],
    [0, -1],
    [1.5, 0],
    [0, 1.5],
    [null, 0],
    [{ $gt: 0 }, 0],
    [1e30, 0],
  ])('rejects messageIndex=%j actionIndex=%j with 400, nothing written', async (messageIndex, actionIndex) => {
    const res = await post({ type: 'save_profile', data, conversationId: CONVO, messageIndex, actionIndex });
    expect(res.status).toBe(400);
    expect(mockProfileUpdate).not.toHaveBeenCalled();
    expect(mockConvoUpdate).not.toHaveBeenCalled();
  });

  it('rejects indices beyond the stored arrays', async () => {
    for (const [m, a] of [[5, 0], [0, 2]]) {
      const res = await post({ type: 'save_profile', data, conversationId: CONVO, messageIndex: m, actionIndex: a });
      expect(res.status).toBe(400);
    }
    expect(mockProfileUpdate).not.toHaveBeenCalled();
    expect(mockConvoUpdate).not.toHaveBeenCalled();
  });

  it('rejects invalid conversationId and 404s an unknown conversation', async () => {
    expect((await post({ type: 'save_profile', data, conversationId: 'nope', messageIndex: 0, actionIndex: 0 })).status).toBe(400);
    mockConvoFindOne.mockReturnValue({ lean: () => Promise.resolve(null) });
    expect((await post({ type: 'save_profile', data, conversationId: CONVO, messageIndex: 0, actionIndex: 0 })).status).toBe(404);
    expect(mockProfileUpdate).not.toHaveBeenCalled();
  });

  it('marks the action applied for valid in-bounds indices, scoped to the caller', async () => {
    const res = await post({ type: 'save_profile', data, conversationId: CONVO, messageIndex: 0, actionIndex: 1 });
    expect(res.status).toBe(200);
    const [filter, update] = mockConvoUpdate.mock.calls[0] as [{ userId: { toString(): string } }, { $set: Record<string, boolean> }];
    expect(filter.userId.toString()).toBe(USER);
    expect(update).toEqual({ $set: { 'messages.0.actions.1.applied': true } });
  });

  it('works without any conversation reference', async () => {
    const res = await post({ type: 'save_profile', data });
    expect(res.status).toBe(200);
    expect(mockConvoUpdate).not.toHaveBeenCalled();
  });
});

describe('add_cabinet', () => {
  it('rejects a type outside the enum', async () => {
    const res = await post({ type: 'add_cabinet', data: { name: 'Zinc', type: 'poison' } });
    expect(res.status).toBe(400);
    expect(mockCabinetCreate).not.toHaveBeenCalled();
  });

  it('rejects non-string names', async () => {
    const res = await post({ type: 'add_cabinet', data: { name: { $ne: 1 }, type: 'supplement' } });
    expect(res.status).toBe(400);
  });

  it('creates with a valid type', async () => {
    const res = await post({ type: 'add_cabinet', data: { name: 'Zinc', type: 'vitamin' } });
    expect(res.status).toBe(200);
    expect(mockCabinetCreate).toHaveBeenCalled();
  });
});
