/** DELETE /auth/account route (#322): delegates to deleteUserData and reports failure honestly. */
import express from 'express';
import request from 'supertest';

jest.mock('resend', () => ({ Resend: jest.fn() }));
jest.mock('google-auth-library', () => ({ OAuth2Client: jest.fn() }));
jest.mock('../middleware/auth', () => ({
  authenticate: (req: { userId?: string; headers: Record<string, string> }, res: { status: (n: number) => { json: (b: unknown) => void } }, next: () => void) => {
    if (!req.headers['x-test-user']) { res.status(401).json({ success: false }); return; }
    req.userId = req.headers['x-test-user'];
    next();
  },
  invalidateAuthCache: jest.fn(),
}));
const mockDelete = jest.fn();
jest.mock('../services/accountDeletion', () => ({
  deleteUserData: (...a: unknown[]) => mockDelete(...a),
}));

import authRouter from '../routes/auth';

const app = express();
app.use(express.json());
app.use('/auth', authRouter);

describe('DELETE /auth/account', () => {
  beforeEach(() => mockDelete.mockReset());

  it('401 without auth and deletes nothing', async () => {
    const res = await request(app).delete('/auth/account');
    expect(res.status).toBe(401);
    expect(mockDelete).not.toHaveBeenCalled();
  });

  it('200 and calls deleteUserData with the authed user id', async () => {
    mockDelete.mockResolvedValue({});
    const res = await request(app).delete('/auth/account').set('x-test-user', 'u1');
    expect(res.status).toBe(200);
    expect(mockDelete).toHaveBeenCalledWith('u1');
  });

  it('500 with a retry message (not success) when deletion fails partway', async () => {
    mockDelete.mockRejectedValue(new Error('boom'));
    const res = await request(app).delete('/auth/account').set('x-test-user', 'u1');
    expect(res.status).toBe(500);
    expect(res.body.success).toBe(false);
    expect(res.body.error).toMatch(/try again/i);
  });

  it('logs only a summarized error (never the raw error object) on failure', async () => {
    const spy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    mockDelete.mockRejectedValue(new Error('boom'));
    await request(app).delete('/auth/account').set('x-test-user', 'u1');
    expect(spy).toHaveBeenCalledWith('Account deletion failed', 'Error: boom');
    spy.mockRestore();
  });
});
