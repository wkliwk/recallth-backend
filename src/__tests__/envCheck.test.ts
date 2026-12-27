import { checkEnv, REQUIRED_ENV, OPTIONAL_ENV } from '../utils/envCheck';
import fs from 'fs';
import path from 'path';

const full = (): NodeJS.ProcessEnv => ({
  JWT_SECRET: 'x'.repeat(32),
  MONGODB_URI: 'mongodb://localhost/test',
  GOOGLE_GEMINI_API_KEY: 'k',
});

describe('checkEnv', () => {
  it('returns no missing vars when all required vars are set', () => {
    expect(checkEnv(full()).missing).toEqual([]);
  });

  it.each(REQUIRED_ENV)('reports %s as missing when unset', (name) => {
    const env = full();
    delete env[name];
    expect(checkEnv(env).missing).toEqual([name]);
  });

  it('treats blank values as missing', () => {
    const env = full();
    env.JWT_SECRET = '   ';
    expect(checkEnv(env).missing).toEqual(['JWT_SECRET']);
  });

  it('warns about unset optional vars without failing', () => {
    const result = checkEnv(full());
    expect(result.missing).toEqual([]);
    expect(result.warnings).toEqual(expect.arrayContaining([...OPTIONAL_ENV]));
  });

  it('never includes values in its output', () => {
    const env = full();
    delete env.MONGODB_URI;
    const out = JSON.stringify(checkEnv(env));
    expect(out).not.toContain('x'.repeat(32));
  });
});

describe('.env.example', () => {
  it('lists every variable read by src (names only, no values)', () => {
    const srcDir = path.join(__dirname, '..');
    const used = new Set<string>();
    const walk = (dir: string) => {
      for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
        if (f.name === '__tests__') continue;
        const p = path.join(dir, f.name);
        if (f.isDirectory()) walk(p);
        else if (p.endsWith('.ts')) {
          for (const m of fs.readFileSync(p, 'utf8').matchAll(/process\.env\.([A-Z_]+)/g)) used.add(m[1]);
        }
      }
    };
    walk(srcDir);
    const example = fs.readFileSync(path.join(srcDir, '..', '.env.example'), 'utf8');
    const lines = example.split('\n');
    for (const name of used) {
      expect(lines.some((l) => new RegExp(`^#?\\s*${name}=`).test(l))).toBe(true);
    }
    for (const l of lines) {
      if (/^[A-Z_]+=/.test(l)) expect(l.split('=')[1]).toBe('');
    }
  });
});
