/**
 * #331: Google email_verified, enumeration-safe login, email format and password byte limits.
 * User model and Google client are mocked; no DB or network.
 */
import express from 'express';
import request from 'supertest';

interface UserDoc { _id: { toString(): string }; email: string; passwordHash?: string; googleId?: string; displayName?: string; save?: () => Promise<void> }
let users: UserDoc[] = [];
const mockCreate = jest.fn();
jest.mock('../models/User', () => ({
  User: {
    findOne: jest.fn(async (f: { email?: string; $or?: Array<{ email?: string; googleId?: string }> }) => {
      if (f.$or) return users.find((u) => f.$or!.some((c) => (c.email && u.email === c.email) || (c.googleId && u.googleId === c.googleId))) ?? null;
      return users.find((u) => u.email === f.email) ?? null;
    }),
    findById: jest.fn(async (id: string) => users.find((u) => u._id.toString() === id) ?? null),
    create: (...a: unknown[]) => mockCreate(...a),
  },
}));
jest.mock('../models/PasswordResetToken', () => ({ PasswordResetToken: {} }));
jest.mock('resend', () => ({ Resend: jest.fn() }));
// Account-deletion models are irrelevant here
jest.mock('../middleware/auth', () => ({
  authenticate: (req: { userId?: string }, _res: unknown, next: () => void) => {
    req.userId = 'u1';
    next();
  },
}));

const mockVerify = jest.fn();
jest.mock('google-auth-library', () => ({
  OAuth2Client: jest.fn().mockImplementation(() => ({ verifyIdToken: (...a: unknown[]) => mockVerify(...a) })),
}));

import bcrypt from 'bcrypt';
import authRouter from '../routes/auth';
import authGoogleRouter from '../routes/authGoogle';

const app = express();
app.use(express.json());
app.use('/auth', authRouter);
app.use('/auth', authGoogleRouter);

let realHash: string;
beforeAll(async () => {
  process.env.JWT_SECRET = 'test-secret';
  process.env.GOOGLE_CLIENT_ID = 'cid';
  realHash = await bcrypt.hash('correct-horse', 4);
});

beforeEach(() => {
  jest.clearAllMocks();
  users = [{ _id: { toString: () => 'u1' }, email: 'a@b.co', passwordHash: realHash }];
  mockCreate.mockImplementation(async (d: { email: string }) => ({ _id: { toString: () => 'new' }, ...d }));
});

describe('POST /auth/google email_verified', () => {
  const payload = (extra: Record<string, unknown>) => ({
    getPayload: () => ({ email: 'A@B.co', sub: 'g1', name: 'A', ...extra }),
  });

  it.each([[false], [undefined], ['true'], [1]])('rejects email_verified=%j with 403 and no user change', async (v) => {
    mockVerify.mockResolvedValue(payload({ email_verified: v }));
    const res = await request(app).post('/auth/google').send({ idToken: 't' });
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('Unable to sign in with Google');
    expect(mockCreate).not.toHaveBeenCalled();
    expect(users[0].googleId).toBeUndefined();
  });

  it('accepts email_verified=true and links the existing account', async () => {
    users[0].save = jest.fn(async () => undefined);
    mockVerify.mockResolvedValue(payload({ email_verified: true }));
    const res = await request(app).post('/auth/google').send({ idToken: 't' });
    expect(res.status).toBe(200);
    expect(res.body.data.token).toBeTruthy();
    expect(users[0].googleId).toBe('g1');
  });

  it('creates a new user when verified', async () => {
    mockVerify.mockResolvedValue({ getPayload: () => ({ email: 'new@x.co', sub: 'g2', email_verified: true }) });
    const res = await request(app).post('/auth/google').send({ idToken: 't' });
    expect(res.status).toBe(200);
    expect(mockCreate).toHaveBeenCalled();
  });

  it('returns 401 (not a crash) when Google rejects the token', async () => {
    mockVerify.mockRejectedValue(new Error('bad token'));
    const res = await request(app).post('/auth/google').send({ idToken: 'junk' });
    expect(res.status).toBe(401);
  });

  it('rejects a non-string idToken', async () => {
    const res = await request(app).post('/auth/google').send({ idToken: { $ne: 1 } });
    expect(res.status).toBe(400);
    expect(mockVerify).not.toHaveBeenCalled();
  });
});

describe('POST /auth/login enumeration safety', () => {
  it('unknown email: same 401 body as wrong password, and a bcrypt compare is still performed', async () => {
    const spy = jest.spyOn(bcrypt, 'compare');
    const wrong = await request(app).post('/auth/login').send({ email: 'a@b.co', password: 'wrong-password' });
    const callsWrong = spy.mock.calls.length;
    const unknown = await request(app).post('/auth/login').send({ email: 'nobody@b.co', password: 'wrong-password' });
    expect(unknown.status).toBe(401);
    expect(unknown.body).toEqual(wrong.body);
    expect(spy.mock.calls.length).toBe(callsWrong + 1);
    spy.mockRestore();
  });

  it('Google-only account returns the generic 401 (no hint) and still runs bcrypt', async () => {
    users.push({ _id: { toString: () => 'u2' }, email: 'g@b.co', googleId: 'g9' });
    const spy = jest.spyOn(bcrypt, 'compare');
    const res = await request(app).post('/auth/login').send({ email: 'g@b.co', password: 'whatever123' });
    expect(res.status).toBe(401);
    expect(res.body.error).toBe('Invalid credentials');
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });

  it('valid credentials still log in', async () => {
    const res = await request(app).post('/auth/login').send({ email: ' A@B.co ', password: 'correct-horse' });
    expect(res.status).toBe(200);
    expect(res.body.data.token).toBeTruthy();
  });

  it.each([
    ['object email', { $ne: '' }, 'correct-horse'],
    ['object password', 'a@b.co', { $ne: '' }],
    ['password over 72 bytes', 'a@b.co', 'x'.repeat(73)],
    ['multibyte over 72 bytes', 'a@b.co', '密'.repeat(25)],
  ])('rejects %s with 400', async (_n, email, password) => {
    const res = await request(app).post('/auth/login').send({ email, password });
    expect(res.status).toBe(400);
  });
});

describe('POST /auth/register', () => {
  it.each(['notanemail', 'a@b', 'a b@c.co', '@c.co', 'a@@c.co', 'x'.repeat(250) + '@c.co'])('rejects email %j', async (email) => {
    const res = await request(app).post('/auth/register').send({ email, password: 'longenough1' });
    expect(res.status).toBe(400);
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it.each([
    ['short', 'short'],
    ['73 bytes', 'x'.repeat(73)],
    ['multibyte >72 bytes', '密'.repeat(25)],
    ['object', { $ne: 1 }],
  ])('rejects password %s', async (_n, password) => {
    const res = await request(app).post('/auth/register').send({ email: 'n@x.co', password });
    expect(res.status).toBe(400);
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it('accepts exactly 72 bytes and normalises email', async () => {
    const res = await request(app).post('/auth/register').send({ email: ' New@X.co ', password: 'x'.repeat(72) });
    expect(res.status).toBe(201);
    expect((mockCreate.mock.calls[0][0] as { email: string }).email).toBe('new@x.co');
  });

  it('still reports an existing email with 409 (product decision, rate-limited elsewhere)', async () => {
    const res = await request(app).post('/auth/register').send({ email: 'A@b.co', password: 'longenough1' });
    expect(res.status).toBe(409);
  });
});

describe('POST /auth/set-password', () => {
  it.each(['short', 'x'.repeat(73), '密'.repeat(25)])('rejects %j', async (password) => {
    users[0].passwordHash = undefined;
    const res = await request(app).post('/auth/set-password').send({ password });
    expect(res.status).toBe(400);
  });

  it('accepts a valid password', async () => {
    users[0].passwordHash = undefined;
    users[0].save = jest.fn(async () => undefined);
    const res = await request(app).post('/auth/set-password').send({ password: 'x'.repeat(72) });
    expect(res.status).toBe(200);
  });
});
