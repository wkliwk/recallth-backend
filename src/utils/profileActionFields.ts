/**
 * Allow-list and value validators for the profile paths that `POST /chat/apply-action`
 * (`save_profile`) may set. Derived from the actions the chat prompt can emit
 * (chatService.ts "save_profile" and the extraction schema) and the HealthProfile schema.
 * Anything not listed here (userId, changeHistory, bloodwork, $-operators, ...) is rejected.
 */

type Validator = (value: unknown) => { ok: true; value: unknown } | { ok: false };

const MAX_STRING = 500;
const MAX_ARRAY = 50;

const ok = (value: unknown) => ({ ok: true as const, value });
const bad = { ok: false as const };

/** Finite number; numeric strings such as "185cm" are coerced like the previous behaviour. */
const num = (min: number, max: number): Validator => (v) => {
  let n: number | undefined;
  if (typeof v === 'number') n = v;
  else if (typeof v === 'string') {
    const parsed = parseFloat(v.replace(/[^0-9.]/g, ''));
    n = parsed;
  }
  if (n === undefined || !Number.isFinite(n) || n < min || n > max) return bad;
  return ok(n);
};

const str: Validator = (v) =>
  typeof v === 'string' && v.trim().length > 0 && v.length <= MAX_STRING ? ok(v.trim()) : bad;

const oneOf = (values: readonly string[]): Validator => (v) => {
  if (typeof v !== 'string') return bad;
  const lower = v.trim().toLowerCase();
  return values.includes(lower) ? ok(lower) : bad;
};

/** Array of non-empty strings; a single string is wrapped into an array. */
const strArray: Validator = (v) => {
  const arr = typeof v === 'string' ? [v] : v;
  if (!Array.isArray(arr) || arr.length > MAX_ARRAY) return bad;
  const out: string[] = [];
  for (const item of arr) {
    if (typeof item !== 'string' || item.trim().length === 0 || item.length > MAX_STRING) return bad;
    out.push(item.trim());
  }
  return ok(out);
};

/** goals.primary: array of strings or { name, emoji?, notes? } objects (matches IGoals). */
const goalArray: Validator = (v) => {
  const arr = typeof v === 'string' ? [v] : v;
  if (!Array.isArray(arr) || arr.length > MAX_ARRAY) return bad;
  const out: Array<string | { name: string; emoji?: string; notes?: string }> = [];
  for (const item of arr) {
    if (typeof item === 'string') {
      if (item.trim().length === 0 || item.length > MAX_STRING) return bad;
      out.push(item.trim());
    } else if (item !== null && typeof item === 'object' && !Array.isArray(item)) {
      const o = item as Record<string, unknown>;
      if (Object.keys(o).some((k) => !['name', 'emoji', 'notes'].includes(k))) return bad;
      if (typeof o.name !== 'string' || o.name.trim().length === 0 || o.name.length > MAX_STRING) return bad;
      const goal: { name: string; emoji?: string; notes?: string } = { name: o.name.trim() };
      for (const k of ['emoji', 'notes'] as const) {
        if (o[k] !== undefined) {
          if (typeof o[k] !== 'string' || (o[k] as string).length > MAX_STRING) return bad;
          goal[k] = o[k] as string;
        }
      }
      out.push(goal);
    } else {
      return bad;
    }
  }
  return ok(out);
};

export const PROFILE_ACTION_FIELDS: ReadonlyMap<string, Validator> = new Map<string, Validator>([
  ['body.height', num(30, 300)],
  ['body.weight', num(2, 700)],
  ['body.age', num(0, 130)],
  ['body.sex', oneOf(['male', 'female', 'other', 'prefer_not_to_say'])],
  ['body.activityLevel', oneOf(['sedentary', 'light', 'moderate', 'active', 'very_active'])],
  ['body.bodyCompositionGoals', str],
  ['diet.dietType', str],
  ['diet.preferences', strArray],
  ['diet.allergies', strArray],
  ['diet.intolerances', strArray],
  ['exercise.type', strArray],
  ['exercise.frequency', str],
  ['exercise.intensity', oneOf(['low', 'moderate', 'high'])],
  ['exercise.goals', strArray],
  ['sleep.schedule', str],
  ['sleep.quality', oneOf(['poor', 'fair', 'good', 'excellent'])],
  ['sleep.issues', strArray],
  ['lifestyle.stressLevel', oneOf(['low', 'moderate', 'high', 'very_high'])],
  ['lifestyle.workType', oneOf(['sedentary', 'light', 'moderate', 'active'])],
  ['lifestyle.alcohol', oneOf(['none', 'occasional', 'moderate', 'heavy'])],
  ['lifestyle.smoking', oneOf(['never', 'former', 'current'])],
  ['goals.primary', goalArray],
]);

export type ProfileSetResult =
  | { ok: true; set: Record<string, unknown> }
  | { ok: false; error: string };

/**
 * Validates a client-supplied `data` object for `save_profile` and returns a safe `$set`.
 * null/undefined values are skipped (as before). Unknown keys or invalid values reject the whole request.
 */
export function buildProfileSet(data: Record<string, unknown>): ProfileSetResult {
  const set: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(data)) {
    const validator = PROFILE_ACTION_FIELDS.get(key);
    if (!validator) return { ok: false, error: 'Unsupported profile field' };
    if (value === null || value === undefined) continue;
    const result = validator(value);
    if (!result.ok) return { ok: false, error: `Invalid value for ${key}` };
    set[key] = result.value;
  }
  return { ok: true, set };
}
