/** HTTP hardening (#325): CORS allow-list, helmet, JSON body limits, error handler. No network. */
import express, { Response } from 'express';
import request from 'supertest';
import {
  configureSecurity, jsonBodyParser, getAllowedOrigins, isOriginAllowed, DEFAULT_CORS_ORIGINS,
} from '../middleware/security';
import { errorHandler } from '../middleware/errorHandler';

function buildApp() {
  const app = express();
  configureSecurity(app);
  app.use(jsonBodyParser());
  const echo = (_req: unknown, res: Response) => void res.json({ ok: true });
  app.get('/health', echo);
  app.post('/cabinet', echo);
  app.post('/cabinet/scan', echo);
  app.post('/nutrition/ocr', echo);
  app.post('/chat', echo);
  app.post('/chat/apply-action', echo);
  app.get('/boom', () => { throw new Error('E11000 duplicate key collection: users secret-internal'); });
  app.get('/missing', () => {
    const e = new Error('Conversation not found') as Error & { statusCode: number };
    e.statusCode = 404;
    throw e;
  });
  app.use(errorHandler);
  return app;
}

const ENV_KEYS = ['CORS_ORIGINS', 'FRONTEND_URL', 'NODE_ENV', 'JSON_BODY_LIMIT'] as const;
const saved: Record<string, string | undefined> = {};
beforeEach(() => {
  for (const k of ENV_KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  jest.restoreAllMocks();
});

const big = (bytes: number) => ({ pad: 'x'.repeat(bytes) });

describe('CORS', () => {
  const preflight = (app: express.Express, origin: string) =>
    request(app).options('/cabinet').set('Origin', origin).set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Headers', 'authorization,content-type');

  it('preflight from an unlisted origin gets no Access-Control-Allow-Origin', async () => {
    const res = await preflight(buildApp(), 'https://evil.example');
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('listed origins are allowed with the requested headers', async () => {
    const res = await preflight(buildApp(), 'https://recallth-web.vercel.app');
    expect(res.status).toBe(204);
    expect(res.headers['access-control-allow-origin']).toBe('https://recallth-web.vercel.app');
    expect(res.headers['access-control-allow-headers']).toMatch(/authorization/i);
    expect(res.headers['access-control-max-age']).toBe('600');
  });

  it('CORS_ORIGINS (comma list, trailing slash tolerated) extends the allow-list', async () => {
    process.env.CORS_ORIGINS = 'https://staging.example.com/, https://other.example.com';
    const app = buildApp();
    expect((await preflight(app, 'https://staging.example.com')).headers['access-control-allow-origin']).toBe('https://staging.example.com');
    expect((await preflight(app, 'https://other.example.com')).headers['access-control-allow-origin']).toBe('https://other.example.com');
  });

  it('requests without Origin (mobile app, curl) work', async () => {
    const res = await request(buildApp()).get('/health');
    expect(res.status).toBe(200);
  });

  it('localhost is allowed in dev but not when NODE_ENV=production', async () => {
    expect(isOriginAllowed('http://localhost:5173')).toBe(true);
    expect(isOriginAllowed('http://127.0.0.1:3000')).toBe(true);
    expect(isOriginAllowed('http://localhost.evil.com')).toBe(false);
    process.env.NODE_ENV = 'production';
    expect(isOriginAllowed('http://localhost:5173')).toBe(false);
    expect(isOriginAllowed('https://recallth.app')).toBe(true);
    expect(isOriginAllowed(undefined)).toBe(true);
  });

  it('allow-list = defaults + FRONTEND_URL + CORS_ORIGINS, deduplicated', () => {
    process.env.FRONTEND_URL = 'https://recallth.app/';
    process.env.CORS_ORIGINS = 'https://a.example, https://a.example';
    const list = getAllowedOrigins();
    expect(list.filter((o) => o === 'https://recallth.app')).toHaveLength(1);
    expect(list).toContain('https://a.example');
    expect(list).toEqual(expect.arrayContaining(DEFAULT_CORS_ORIGINS));
  });
});

describe('helmet', () => {
  it('sets security headers and no X-Powered-By; image proxy stays embeddable cross-origin', async () => {
    const res = await request(buildApp()).get('/health');
    expect(res.headers['x-powered-by']).toBeUndefined();
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['strict-transport-security']).toBeDefined();
    expect(res.headers['x-frame-options']).toBeDefined();
    expect(res.headers['cross-origin-resource-policy']).toBe('cross-origin');
  });
});

describe('JSON body limits', () => {
  it('1 MB default: a ~1.1 MB body on a normal route is 413 with a safe message', async () => {
    const res = await request(buildApp()).post('/cabinet').set('Authorization', 'Bearer t').send(big(1_100_000));
    expect(res.status).toBe(413);
    expect(res.body).toEqual({ success: false, error: 'Request body too large', data: null });
  });

  it('normal-sized bodies pass on normal routes', async () => {
    expect((await request(buildApp()).post('/cabinet').send(big(200_000))).status).toBe(200);
  });

  it.each(['/cabinet/scan', '/nutrition/ocr', '/chat'])('%s accepts a ~3 MB base64 image when authenticated', async (path) => {
    const res = await request(buildApp()).post(path).set('Authorization', 'Bearer t').send(big(3_000_000));
    expect(res.status).toBe(200);
  });

  it('image routes still cap at 10 MB', async () => {
    const res = await request(buildApp()).post('/cabinet/scan').set('Authorization', 'Bearer t').send(big(10_500_000));
    expect(res.status).toBe(413);
  });

  it('anonymous callers do not get the large limit', async () => {
    expect((await request(buildApp()).post('/cabinet/scan').send(big(3_000_000))).status).toBe(413);
  });

  it('other chat routes keep the 1 MB limit', async () => {
    const res = await request(buildApp()).post('/chat/apply-action').set('Authorization', 'Bearer t').send(big(3_000_000));
    expect(res.status).toBe(413);
  });

  it('malformed JSON is a 400 with a generic message', async () => {
    const res = await request(buildApp()).post('/cabinet').set('Content-Type', 'application/json').send('{"a":');
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Invalid JSON body');
  });
});

describe('error handler', () => {
  it('5xx responses are generic and the error is logged server-side', async () => {
    const res = await request(buildApp()).get('/boom');
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ success: false, error: 'Internal Server Error', data: null });
    expect(JSON.stringify(res.body)).not.toMatch(/E11000|secret-internal/);
    expect(console.error).toHaveBeenCalled();
  });

  it('explicit operational 4xx errors keep their message', async () => {
    const res = await request(buildApp()).get('/missing');
    expect(res.status).toBe(404);
    expect(res.body.error).toBe('Conversation not found');
  });
});
