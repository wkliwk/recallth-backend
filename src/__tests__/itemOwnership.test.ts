/**
 * #328: side-effect, dose-log and dose-effect records must reference a cabinet item
 * owned by the caller; item-name lookups are scoped by userId.
 */
import express from 'express';
import request from 'supertest';
import { Types } from 'mongoose';

const USER = '507f1f77bcf86cd799439011';
const ITEM = '507f1f77bcf86cd7994390aa';

const mockExists = jest.fn();
const mockCabinetFind = jest.fn();
jest.mock('../models/CabinetItem', () => ({
  CabinetItem: {
    exists: (...a: unknown[]) => mockExists(...a),
    find: (...a: unknown[]) => mockCabinetFind(...a),
  },
}));
const mockSideCreate = jest.fn();
jest.mock('../models/SideEffect', () => ({
  SideEffect: { create: (...a: unknown[]) => mockSideCreate(...a) },
}));
const mockDoseCreate = jest.fn();
const mockDoseFindOne = jest.fn();
jest.mock('../models/DoseLog', () => ({
  DoseLog: {
    create: (...a: unknown[]) => mockDoseCreate(...a),
    findOne: (...a: unknown[]) => mockDoseFindOne(...a),
  },
}));
const mockEffectUpdate = jest.fn();
jest.mock('../models/DoseEffect', () => ({
  DoseEffect: { findOneAndUpdate: (...a: unknown[]) => mockEffectUpdate(...a) },
}));
jest.mock('../models/IntakeLog', () => ({ IntakeLog: {} }));
jest.mock('../models/UserSettings', () => ({ UserSettings: {} }));
jest.mock('../middleware/auth', () => ({
  authenticate: (req: { userId?: string }, _res: unknown, next: () => void) => {
    req.userId = '507f1f77bcf86cd799439011';
    next();
  },
}));

import sideEffectsRouter from '../routes/sideEffects';
import { scheduleRouter } from '../routes/schedule';
import { intakeRouter } from '../routes/intake';
import { assertOwnsCabinetItem } from '../utils/ownership';

const app = express();
app.use(express.json());
app.use((req, _res, next) => {
  (req as unknown as { userId: string }).userId = USER;
  next();
});
app.use('/side-effects', sideEffectsRouter);
app.use('/schedule', scheduleRouter);
app.use('/intake', intakeRouter);

beforeEach(() => {
  jest.clearAllMocks();
  mockSideCreate.mockResolvedValue({ _id: 'x' });
  mockDoseCreate.mockResolvedValue({ _id: 'y' });
  mockDoseFindOne.mockReturnValue({ lean: () => Promise.resolve({ _id: 'd' }) });
  mockEffectUpdate.mockResolvedValue({ _id: 'e' });
});

describe('not-owned item id returns 404 and writes nothing', () => {
  beforeEach(() => mockExists.mockResolvedValue(null));

  it('POST /side-effects', async () => {
    const res = await request(app).post('/side-effects').send({ cabinetItemId: ITEM, symptom: 'rash', rating: 3 });
    expect(res.status).toBe(404);
    expect(mockSideCreate).not.toHaveBeenCalled();
  });

  it('POST /schedule/log-dose', async () => {
    const res = await request(app).post('/schedule/log-dose').send({ supplementId: ITEM, supplementName: 'Zinc' });
    expect(res.status).toBe(404);
    expect(mockDoseCreate).not.toHaveBeenCalled();
  });

  it('POST /intake/effect', async () => {
    const res = await request(app)
      .post('/intake/effect')
      .send({ doseLogId: ITEM, supplementId: ITEM, supplementName: 'Zinc', energy: 3 });
    expect(res.status).toBe(404);
    expect(mockEffectUpdate).not.toHaveBeenCalled();
  });

  it('ownership query is scoped to the caller userId', async () => {
    await request(app).post('/side-effects').send({ cabinetItemId: ITEM, symptom: 'rash', rating: 3 });
    const filter = mockExists.mock.calls[0][0] as { _id: Types.ObjectId; userId: Types.ObjectId };
    expect(filter._id.toString()).toBe(ITEM);
    expect(filter.userId.toString()).toBe(USER);
  });
});

describe('owned item id still works', () => {
  beforeEach(() => mockExists.mockResolvedValue({ _id: ITEM }));

  it('POST /side-effects', async () => {
    const res = await request(app).post('/side-effects').send({ cabinetItemId: ITEM, symptom: 'rash', rating: 3 });
    expect(res.status).toBe(201);
  });

  it('POST /schedule/log-dose', async () => {
    const res = await request(app).post('/schedule/log-dose').send({ supplementId: ITEM, supplementName: 'Zinc' });
    expect(res.status).toBe(201);
  });

  it('POST /intake/effect', async () => {
    const res = await request(app)
      .post('/intake/effect')
      .send({ doseLogId: ITEM, supplementId: ITEM, supplementName: 'Zinc', energy: 3 });
    expect(res.status).toBe(200);
  });
});

describe('assertOwnsCabinetItem', () => {
  it('sends the same 404 body used for a missing item', async () => {
    mockExists.mockResolvedValue(null);
    const json = jest.fn();
    const res = { status: jest.fn().mockReturnValue({ json }) };
    const ok = await assertOwnsCabinetItem(USER, ITEM, res as never);
    expect(ok).toBe(false);
    expect(res.status).toHaveBeenCalledWith(404);
    expect(json).toHaveBeenCalledWith({ success: false, data: null, error: 'Cabinet item not found' });
  });
});
