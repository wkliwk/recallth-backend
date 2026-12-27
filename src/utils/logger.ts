/**
 * Privacy-safe logging helpers. Logs must never contain user health data
 * (supplement/food names, workout or goal text, raw AI output) or submitted
 * values echoed back by validation errors.
 */

const MAX_MESSAGE_LENGTH = 200;
// Errors whose messages embed submitted values (Mongoose validation/cast errors).
const VALUE_BEARING_ERRORS = new Set(['ValidationError', 'CastError', 'ValidatorError', 'StrictModeError']);

export function summarizeError(err: unknown): string {
  if (!(err instanceof Error)) return `NonError(${typeof err})`;
  if (VALUE_BEARING_ERRORS.has(err.name)) return err.name;
  const msg = (err.message ?? '').replace(/\s+/g, ' ').trim();
  const clipped = msg.length > MAX_MESSAGE_LENGTH ? `${msg.slice(0, MAX_MESSAGE_LENGTH)}...` : msg;
  return clipped ? `${err.name}: ${clipped}` : err.name;
}

export function logError(tag: string, err?: unknown): void {
  if (err === undefined) console.error(tag);
  else console.error(tag, summarizeError(err));
}

export function logWarn(tag: string, err?: unknown): void {
  if (err === undefined) console.warn(tag);
  else console.warn(tag, summarizeError(err));
}
