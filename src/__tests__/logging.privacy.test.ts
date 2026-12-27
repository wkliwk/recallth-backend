import fs from 'fs';
import path from 'path';
import mongoose from 'mongoose';
import { summarizeError, logError, logWarn } from '../utils/logger';

describe('logger', () => {
  afterEach(() => jest.restoreAllMocks());

  it('prints only name and a truncated message', () => {
    const err = new Error('x'.repeat(500));
    const out = summarizeError(err);
    expect(out.startsWith('Error: ')).toBe(true);
    expect(out.length).toBeLessThan(260);
  });

  it('omits the message of Mongoose validation errors (may echo submitted values)', () => {
    const schema = new mongoose.Schema({ name: { type: String, enum: ['a'] } });
    const M = mongoose.model('LogPrivacyProbe', schema);
    const err = new M({ name: 'SECRET-SUPPLEMENT' }).validateSync();
    expect(err).toBeDefined();
    expect(err!.message).toContain('SECRET-SUPPLEMENT');
    expect(summarizeError(err)).toBe('ValidationError');
  });

  it('does not print non-Error values', () => {
    expect(summarizeError({ secret: 'raw model output' })).toBe('NonError(object)');
    expect(summarizeError('raw model output')).toBe('NonError(string)');
  });

  it('logError / logWarn never pass the original error object to console', () => {
    const e = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const w = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    logError('[tag]', new Error('boom'));
    logWarn('[tag]', new Error('boom'));
    expect(e).toHaveBeenCalledWith('[tag]', 'Error: boom');
    expect(w).toHaveBeenCalledWith('[tag]', 'Error: boom');
  });
});

describe('source log statements', () => {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
      if (d.name === '__tests__' || d.name === 'scripts') continue;
      const p = path.join(dir, d.name);
      if (d.isDirectory()) walk(p);
      else if (p.endsWith('.ts')) files.push(p);
    }
  };
  walk(path.join(__dirname, '..'));

  const calls = (file: string): string[] => {
    const src = fs.readFileSync(file, 'utf8');
    return [...src.matchAll(/console\.(?:log|warn|error|info)\(([\s\S]*?)\);/g)].map((m) => m[1]);
  };

  it('no console.error/warn outside the logger prints an error object or raw value', () => {
    const offenders: string[] = [];
    for (const f of files) {
      if (f.endsWith(path.join('utils', 'logger.ts'))) continue;
      const src = fs.readFileSync(f, 'utf8');
      for (const m of src.matchAll(/console\.(?:error|warn)\(([\s\S]*?)\);/g)) {
        if (/,\s*(?:err|error|aiErr|parseErr|e)\b|\$\{raw\}|,\s*raw\b(?!\.)/.test(m[1])) offenders.push(`${path.basename(f)}: ${m[0].slice(0, 80)}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('no log statement interpolates item/food/supplement names or raw AI output', () => {
    const offenders: string[] = [];
    for (const f of files) {
      for (const c of calls(f)) {
        if (/\$\{(?:name|nameZh|item\.name|food\.name|canonicalName|displayName)\b/.test(c) || /\$\{raw\}|,\s*raw\b(?!\.)/.test(c) || /cacheKey/.test(c)) {
          offenders.push(`${path.basename(f)}: ${c.slice(0, 80)}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it('the error handler logs name and truncated message only', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'middleware', 'errorHandler.ts'), 'utf8');
    expect(src).toMatch(/summarizeError|logError/);
  });
});
