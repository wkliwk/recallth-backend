import { Request, Response, NextFunction } from 'express';
import { summarizeError } from '../utils/logger';

interface AppError extends Error {
  statusCode?: number;
}

export const errorHandler = (
  err: AppError,
  _req: Request,
  res: Response,
  _next: NextFunction
): void => {
  const statusCode = err.statusCode || 500;
  const message = err.message || 'Internal Server Error';

  console.error(`[Error] ${statusCode}: ${summarizeError(err)}`);

  res.status(statusCode).json({
    success: false,
    error: message,
    data: null,
  });
};
