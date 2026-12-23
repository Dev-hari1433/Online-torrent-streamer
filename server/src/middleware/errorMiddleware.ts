import { Request, Response, NextFunction } from 'express';
import { ZodError } from 'zod';
import { config } from '../config';

export interface AppError extends Error {
  status?: number;
  code?: string;
  discoveryState?: any;
}

/**
 * Express error handler middleware.
 */
export const errorMiddleware = (
  err: AppError,
  req: Request,
  res: Response,
  next: NextFunction
): void => {
  // If headers already sent, delegate to default express error handler
  if (res.headersSent) {
    return next(err);
  }

  // Handle Zod Schema Validation Errors
  if (err instanceof ZodError) {
    res.status(400).json({
      error: 'Validation failed',
      details: err.errors.map((e) => ({
        field: e.path.join('.'),
        message: e.message,
      })),
    });
    return;
  }

  if ((err as any).code === 'LIMIT_FILE_SIZE') {
    res.status(413).json({
      error: `This .torrent file is too large for the server (limit ${config.MAX_TORRENT_SIZE_MB} MB). Try a torrent with fewer or smaller files.`,
      code: 'TORRENT_TOO_LARGE',
    });
    return;
  }

  console.error(`[Error] Request to ${req.method} ${req.url} failed:`, err);

  const statusCode = (err as any).status || 500;
  const message = err.message || 'Internal Server Error';
  const code = (err as any).code;
  const discoveryState = (err as any).discoveryState;

  res.status(statusCode).json({
    error: message,
    ...(code && { code }),
    ...(discoveryState && { discoveryState }),
    ...(process.env.NODE_ENV !== 'production' && { stack: err.stack }),
  });
};
