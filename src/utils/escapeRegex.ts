/**
 * Helpers for safely turning user text into a RegExp / Mongo $regex.
 * Never pass raw user input to `new RegExp()` or `$regex` (ReDoS, invalid-pattern 500s).
 */

/** Maximum accepted length of a user-supplied search string. */
export const MAX_SEARCH_LENGTH = 100;

/** Escape every regex metacharacter so the text is matched literally. */
export function escapeRegex(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export type SearchParam =
  | { ok: true; value: string }
  | { ok: false; error: string };

/**
 * Validate a query-string search parameter: must be a single string (not an array/object
 * from `?q=a&q=b`) of at most MAX_SEARCH_LENGTH characters. Returns the trimmed value.
 */
export function parseSearchParam(raw: unknown, name = 'q'): SearchParam {
  if (typeof raw !== 'string') {
    return { ok: false, error: `${name} must be a single string` };
  }
  const value = raw.trim();
  if (value.length > MAX_SEARCH_LENGTH) {
    return { ok: false, error: `${name} must be at most ${MAX_SEARCH_LENGTH} characters` };
  }
  return { ok: true, value };
}
