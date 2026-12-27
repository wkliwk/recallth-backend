import bcrypt from 'bcrypt';

/** bcrypt only uses the first 72 bytes of the input; longer passwords are rejected rather than silently truncated. */
export const MAX_PASSWORD_BYTES = 72;
export const MIN_PASSWORD_LENGTH = 8;
const MAX_EMAIL_LENGTH = 254;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Cost-12 hash of a throwaway string; compared against when the account does not exist (or has no password)
// so unknown-email and wrong-password logins take the same time.
const DUMMY_HASH = '$2b$12$Hp/WdVXApzU5306ZywuAEe7k5pI8wSNWouVxpL0Njvq4QsTEJO36O';

/** Returns an error message for an invalid new password, or null when acceptable. */
export function validateNewPassword(password: unknown): string | null {
  if (typeof password !== 'string') return 'Password must be a string';
  if (password.length < MIN_PASSWORD_LENGTH) return 'Password must be at least 8 characters';
  if (Buffer.byteLength(password, 'utf8') > MAX_PASSWORD_BYTES) {
    return `Password must be at most ${MAX_PASSWORD_BYTES} bytes`;
  }
  return null;
}

/** Trimmed + lower-cased email, or null if it is not a string of valid shape. */
export function normalizeEmail(email: unknown): string | null {
  if (typeof email !== 'string') return null;
  const e = email.trim().toLowerCase();
  if (e.length === 0 || e.length > MAX_EMAIL_LENGTH || !EMAIL_RE.test(e)) return null;
  return e;
}

/** Burns the same bcrypt work as a real comparison and always returns false. */
export async function dummyPasswordCompare(password: string): Promise<false> {
  await bcrypt.compare(password, DUMMY_HASH);
  return false;
}
