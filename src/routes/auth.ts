import { Router, Request, Response } from 'express';
import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import { OAuth2Client } from 'google-auth-library';
import { User } from '../models/User';
import { PasswordResetToken } from '../models/PasswordResetToken';
import { authenticate, AuthRequest } from '../middleware/auth';
import { Resend } from 'resend';
import * as crypto from 'crypto';
import { BloodworkEntry } from '../models/BloodworkEntry';
import { BodyStatEntry } from '../models/BodyStatEntry';
import { CabinetItem } from '../models/CabinetItem';
import { CabinetChangeLog } from '../models/CabinetChangeLog';
import { Conversation } from '../models/Conversation';
import { DailyLog } from '../models/DailyLog';
import { DoseLog } from '../models/DoseLog';
import { ExtractionReview } from '../models/ExtractionReview';
import { GoalCheckIn } from '../models/GoalCheckIn';
import { HealthProfile } from '../models/HealthProfile';
import { InsightCache } from '../models/InsightCache';
import { IntakeLog } from '../models/IntakeLog';
import { MealEntry, UserNutritionCategory, UserNutritionCustomConfig } from '../models/Nutrition';
import { SideEffect } from '../models/SideEffect';
import { UserFoodItem } from '../models/UserFoodItem';
import { UserSettings } from '../models/UserSettings';

const router = Router();
const SALT_ROUNDS = 12;

// bcrypt silently ignores bytes after 72, so longer passwords are rejected rather than truncated.
const PASSWORD_MAX_BYTES = 72;
const RESET_TOKEN_FORMAT = /^[0-9a-f]{64}$/; // crypto.randomBytes(32).toString('hex')
const RESET_TOKEN_HASH_PREFIX = 'sha256:';

// Prefix keeps a hash stored at rest from ever matching the legacy plaintext (raw) lookup.
const hashResetToken = (raw: string): string =>
  RESET_TOKEN_HASH_PREFIX + crypto.createHash('sha256').update(raw).digest('hex');

const isString = (v: unknown): v is string => typeof v === 'string';

// POST /auth/register
router.post('/register', async (req: Request, res: Response): Promise<void> => {
  const { email, password } = req.body as { email?: unknown; password?: unknown };

  if (!isString(email) || !isString(password) || !email || !password) {
    res.status(400).json({ success: false, data: null, error: 'Email and password are required' });
    return;
  }

  if (password.length < 8) {
    res.status(400).json({ success: false, data: null, error: 'Password must be at least 8 characters' });
    return;
  }

  const existing = await User.findOne({ email: email.toLowerCase() });
  if (existing) {
    res.status(409).json({ success: false, data: null, error: 'Email already registered' });
    return;
  }

  const passwordHash = await bcrypt.hash(password, SALT_ROUNDS);
  const user = await User.create({ email: email.toLowerCase(), passwordHash });

  const secret = process.env.JWT_SECRET!;
  const token = jwt.sign({ userId: user._id.toString() }, secret, { expiresIn: '30d' });

  res.status(201).json({
    success: true,
    data: { token, userId: user._id, email: user.email },
    error: null,
  });
});

// POST /auth/login
router.post('/login', async (req: Request, res: Response): Promise<void> => {
  const { email, password } = req.body as { email?: unknown; password?: unknown };

  if (!isString(email) || !isString(password) || !email || !password) {
    res.status(400).json({ success: false, data: null, error: 'Email and password are required' });
    return;
  }

  const user = await User.findOne({ email: email.toLowerCase() });
  if (!user) {
    res.status(401).json({ success: false, data: null, error: 'Invalid credentials' });
    return;
  }

  if (!user.passwordHash) {
    res.status(401).json({ success: false, data: null, error: 'No password set for this account. Please sign in with Google, or set a password in your account settings.' });
    return;
  }
  const valid = await bcrypt.compare(password, user.passwordHash);
  if (!valid) {
    res.status(401).json({ success: false, data: null, error: 'Invalid credentials' });
    return;
  }

  const secret = process.env.JWT_SECRET!;
  const token = jwt.sign({ userId: user._id.toString() }, secret, { expiresIn: '30d' });

  res.json({
    success: true,
    data: { token, userId: user._id, email: user.email },
    error: null,
  });
});

// POST /auth/set-password
router.post('/set-password', authenticate, async (req: AuthRequest, res: Response): Promise<void> => {
  const { password } = req.body;

  if (!password || typeof password !== 'string') {
    res.status(400).json({ success: false, data: null, error: 'Password is required' });
    return;
  }

  if (password.length < 8) {
    res.status(400).json({ success: false, data: null, error: 'Password must be at least 8 characters' });
    return;
  }

  const user = await User.findById(req.userId);
  if (!user) {
    res.status(404).json({ success: false, data: null, error: 'User not found' });
    return;
  }

  if (user.passwordHash) {
    res.status(400).json({ success: false, data: null, error: 'Password already set for this account' });
    return;
  }

  user.passwordHash = await bcrypt.hash(password, SALT_ROUNDS);
  await user.save();

  res.json({ success: true, data: null, error: null });
});

// GET /auth/me
router.get('/me', authenticate, async (req: AuthRequest, res: Response): Promise<void> => {
  const user = await User.findById(req.userId);
  if (!user) {
    res.status(404).json({ success: false, data: null, error: 'User not found' });
    return;
  }
  res.json({
    success: true,
    data: {
      userId: user._id,
      email: user.email,
      hasPassword: !!user.passwordHash,
      googleLinked: !!user.googleId,
      isAdmin: user.isAdmin ?? false,
    },
    error: null,
  });
});

// POST /auth/link-google
router.post('/link-google', authenticate, async (req: AuthRequest, res: Response): Promise<void> => {
  const { googleToken } = req.body;

  if (!googleToken || typeof googleToken !== 'string') {
    res.status(400).json({ success: false, data: null, error: 'googleToken is required' });
    return;
  }

  const clientId = process.env.GOOGLE_CLIENT_ID;
  if (!clientId) {
    res.status(500).json({ success: false, data: null, error: 'Google SSO not configured' });
    return;
  }

  const client = new OAuth2Client(clientId);
  const ticket = await client.verifyIdToken({ idToken: googleToken, audience: clientId });
  const payload = ticket.getPayload();

  if (!payload || !payload.sub) {
    res.status(401).json({ success: false, data: null, error: 'Invalid Google token' });
    return;
  }

  const googleId = payload.sub;

  // Check if this Google account is already linked to a different user
  const existingLinked = await User.findOne({ googleId });
  if (existingLinked && existingLinked._id.toString() !== req.userId) {
    res.status(409).json({ success: false, data: null, error: 'This Google account is already linked to another user' });
    return;
  }

  const user = await User.findById(req.userId);
  if (!user) {
    res.status(404).json({ success: false, data: null, error: 'User not found' });
    return;
  }

  user.googleId = googleId;
  await user.save();

  res.json({ success: true, data: null, error: null });
});

// POST /auth/forgot-password — send a password reset email
router.post('/forgot-password', async (req: Request, res: Response): Promise<void> => {
  const { email } = req.body as { email?: unknown };
  if (!isString(email) || !email) {
    res.status(400).json({ success: false, data: null, error: 'Email is required' });
    return;
  }

  // Always return success to avoid email enumeration
  const user = await User.findOne({ email: email.trim().toLowerCase() }).lean();
  if (!user) {
    res.json({ success: true, data: null, error: null });
    return;
  }

  // Invalidate any existing tokens for this user
  await PasswordResetToken.deleteMany({ userId: user._id });

  const rawToken = crypto.randomBytes(32).toString('hex');
  const expiresAt = new Date(Date.now() + 60 * 60 * 1000); // 1 hour
  await PasswordResetToken.create({ userId: user._id, token: hashResetToken(rawToken), expiresAt });

  const resendApiKey = process.env.RESEND_API_KEY;
  if (resendApiKey) {
    const resend = new Resend(resendApiKey);
    const frontendUrl = process.env.FRONTEND_URL ?? 'https://recallth.app';
    const resetUrl = `${frontendUrl}/reset-password?token=${rawToken}`;
    await resend.emails.send({
      from: 'Recallth <noreply@recallth.app>',
      to: email.trim().toLowerCase(),
      subject: 'Reset your Recallth password',
      html: `<p>Click the link below to reset your password. This link expires in 1 hour.</p>
             <p><a href="${resetUrl}">${resetUrl}</a></p>
             <p>If you did not request a password reset, you can safely ignore this email.</p>`,
    });
  }

  res.json({ success: true, data: null, error: null });
});

// POST /auth/reset-password — set a new password using a valid reset token
router.post('/reset-password', async (req: Request, res: Response): Promise<void> => {
  const { token, password } = req.body as { token?: unknown; password?: unknown };

  // Validate shape BEFORE any query: a non-string token (e.g. {"$ne":null}) would otherwise be
  // interpreted by Mongo as an operator and match any pending reset.
  if (!isString(token) || !RESET_TOKEN_FORMAT.test(token) || !isString(password)) {
    res.status(400).json({ success: false, data: null, error: 'Invalid or expired reset link' });
    return;
  }
  if (password.length < 8) {
    res.status(400).json({ success: false, data: null, error: 'Password must be at least 8 characters' });
    return;
  }
  if (Buffer.byteLength(password, 'utf8') > PASSWORD_MAX_BYTES) {
    res.status(400).json({ success: false, data: null, error: 'Password must be at most 72 bytes' });
    return;
  }

  const hashed = await bcrypt.hash(password, SALT_ROUNDS);

  // Atomically claim (find + delete) the token so it can only be used once, even under concurrent
  // requests. The raw value is also accepted so tokens issued before hashing (plaintext at rest)
  // work for their remaining TTL; both candidates are strings.
  const resetToken = await PasswordResetToken.findOneAndDelete({
    token: { $in: [hashResetToken(token), token] },
    expiresAt: { $gt: new Date() },
  });
  if (!resetToken) {
    res.status(400).json({ success: false, data: null, error: 'Invalid or expired reset link' });
    return;
  }

  // The field is `passwordHash` (the old code wrote `password`, which strict mode dropped).
  const updated = await User.findOneAndUpdate(
    { _id: resetToken.userId },
    { $set: { passwordHash: hashed, passwordChangedAt: new Date() } },
    { new: true }
  );
  if (!updated) {
    res.status(400).json({ success: false, data: null, error: 'Invalid or expired reset link' });
    return;
  }

  res.json({ success: true, data: null, error: null });
});

// DELETE /auth/account — permanently delete the authenticated user and all their data
router.delete('/account', authenticate, async (req: AuthRequest, res: Response): Promise<void> => {
  const userId = req.userId;
  if (!userId) {
    res.status(401).json({ success: false, data: null, error: 'Unauthorized' });
    return;
  }

  await Promise.all([
    BloodworkEntry.deleteMany({ userId }),
    BodyStatEntry.deleteMany({ userId }),
    CabinetItem.deleteMany({ userId }),
    CabinetChangeLog.deleteMany({ userId }),
    Conversation.deleteMany({ userId }),
    DailyLog.deleteMany({ userId }),
    DoseLog.deleteMany({ userId }),
    ExtractionReview.deleteMany({ userId }),
    GoalCheckIn.deleteMany({ userId }),
    HealthProfile.deleteOne({ userId }),
    InsightCache.deleteMany({ userId }),
    IntakeLog.deleteMany({ userId }),
    MealEntry.deleteMany({ userId }),
    UserNutritionCategory.deleteMany({ userId }),
    UserNutritionCustomConfig.deleteMany({ userId }),
    SideEffect.deleteMany({ userId }),
    UserFoodItem.deleteMany({ userId }),
    UserSettings.deleteOne({ userId }),
  ]);

  await User.deleteOne({ _id: userId });

  res.json({ success: true, data: null, error: null });
});

export default router;
