import { Request, Response, NextFunction } from 'express';

interface AppError extends Error {
  statusCode?: number;
  status?: number;
  type?: string;
  expose?: boolean;
}

/**
 * Log the full error server-side. Clients get a generic message for 5xx; the original message
 * is returned only for known operational 4xx errors (explicit `statusCode`, or body-parser errors).
 */
export const errorHandler = (
  err: AppError,
  _req: Request,
  res: Response,
  _next: NextFunction
): void => {
  const raw = err.statusCode ?? err.status;
  const statusCode = typeof raw === 'number' && raw >= 400 && raw < 600 ? raw : 500;

  console.error(`[Error] ${statusCode}:`, err);

  let message = 'Internal Server Error';
  if (statusCode < 500) {
    if (err.type === 'entity.too.large') message = 'Request body too large';
    else if (typeof err.type === 'string' && err.type.startsWith('entity.parse')) message = 'Invalid JSON body';
    else if (err.statusCode !== undefined || err.expose === true) message = err.message || 'Bad Request';
    else message = 'Bad Request';
  }

  res.status(statusCode).json({
    success: false,
    error: message,
    data: null,
  });
};
