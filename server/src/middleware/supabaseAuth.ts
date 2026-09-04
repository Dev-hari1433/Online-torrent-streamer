import { NextFunction, Request, Response } from 'express';
import { SupabaseRepository } from '../infra/SupabaseRepository';

export type AuthenticatedRequest = Request & { authUserId?: string };

/**
 * Non-blocking authentication: a valid Bearer token enriches the request so
 * history can be recorded. Anonymous local streaming remains supported.
 */
export const optionalSupabaseAuth = async (req: AuthenticatedRequest, _res: Response, next: NextFunction): Promise<void> => {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) {
    next();
    return;
  }
  const user = await SupabaseRepository.verifyAccessToken(header.slice(7).trim());
  if (user) req.authUserId = user.id;
  next();
};
