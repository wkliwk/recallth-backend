/**
 * Baseline HTTP hardening (#325): CORS allow-list, security headers, JSON body limits.
 */
import express, { Application, Request, Response, NextFunction, RequestHandler } from 'express';
import cors, { CorsOptions } from 'cors';
import helmet from 'helmet';

/** Known first-party web origins. Extend with CORS_ORIGINS (comma separated) and FRONTEND_URL. */
export const DEFAULT_CORS_ORIGINS = [
  'https://recallth.app',
  'https://www.recallth.app',
  'https://recallth-web.vercel.app',
  'https://recallth.vercel.app',
];

const LOCALHOST_RE = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;

function normalizeOrigin(value: string): string {
  return value.trim().replace(/\/+$/, '');
}

/** Allow-list = defaults + FRONTEND_URL + CORS_ORIGINS. Localhost is allowed outside production. */
export function getAllowedOrigins(env: NodeJS.ProcessEnv = process.env): string[] {
  const extra = (env.CORS_ORIGINS ?? '').split(',').map(normalizeOrigin).filter(Boolean);
  const frontend = env.FRONTEND_URL ? [normalizeOrigin(env.FRONTEND_URL)] : [];
  return Array.from(new Set([...DEFAULT_CORS_ORIGINS, ...frontend, ...extra]));
}

export function isOriginAllowed(origin: string | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!origin) return true; // native mobile app, curl, server-to-server: no Origin header
  if (getAllowedOrigins(env).includes(origin)) return true;
  return env.NODE_ENV !== 'production' && LOCALHOST_RE.test(origin);
}

export function corsMiddleware(): RequestHandler {
  const options: CorsOptions = {
    // Disallowed origins simply get no Access-Control-Allow-Origin header (browser blocks them); no error.
    origin: (origin, cb) => cb(null, isOriginAllowed(origin)),
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    maxAge: 600,
  };
  return cors(options);
}

/** `app.disable('x-powered-by')`, helmet defaults and the CORS allow-list. */
export function configureSecurity(app: Application): void {
  app.disable('x-powered-by');
  // CORP cross-origin: /img/image-proxy is loaded via <img src> from the web app's origin.
  app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));
  app.use(corsMiddleware());
}

// ─── JSON body limits ────────────────────────────────────────────────────────

/** Routes that take base64 images in a JSON body (larger limit, authenticated callers only). */
const IMAGE_BODY_ROUTES: RegExp[] = [
  /^\/cabinet\/(scan|identify|product-image)\/?$/,
  /^\/chat\/?$/,
  /^\/nutrition\/ocr\/?$/,
];

/**
 * Default JSON limit (JSON_BODY_LIMIT, 1mb); JSON_IMAGE_BODY_LIMIT (10mb) only for POSTs to the
 * base64-image routes, and only when an Authorization header is present so anonymous callers
 * cannot make the server buffer 10 MB before being rejected with 401.
 */
export function jsonBodyParser(): RequestHandler {
  const small = express.json({ limit: process.env.JSON_BODY_LIMIT || '1mb' });
  const large = express.json({ limit: process.env.JSON_IMAGE_BODY_LIMIT || '10mb' });
  return (req: Request, res: Response, next: NextFunction) => {
    const isImageRoute = req.method === 'POST' && IMAGE_BODY_ROUTES.some((re) => re.test(req.path));
    const hasAuth = typeof req.headers.authorization === 'string' && req.headers.authorization.startsWith('Bearer ');
    return (isImageRoute && hasAuth ? large : small)(req, res, next);
  };
}
