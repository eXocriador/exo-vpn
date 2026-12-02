import type { NextFunction, Request, Response } from 'express';
import db from '../db';
import type { Telemetry } from '../telemetry';
import { sessionUser, type Recheck } from './session';

export interface Account {
  id: string;
  username: string;
  role: 'admin' | 'user';
  status: 'pending' | 'approved' | 'rejected';
  auth: 'local' | 'oidc';
}

declare global {
  namespace Express {
    interface Request {
      user?: Account;
    }
  }
}

export interface Guards {
  authenticate(req: Request, res: Response, next: NextFunction): Promise<void>;
  requireApproved(req: Request, res: Response, next: NextFunction): void;
  requireAdmin(req: Request, res: Response, next: NextFunction): void;
}

export function createGuards(recheck: Recheck | null, telemetry: Telemetry): Guards {
  return {
    async authenticate(req, res, next) {
      try {
        const userId = await sessionUser(req, recheck);
        // The row is read on every request, so a ban, a deletion or a new role applies at once.
        const account = userId
          ? await db.get<Account>('SELECT id, username, role, status, auth FROM users WHERE id = ?', [userId])
          : undefined;
        if (!account) {
          res.status(401).json({ message: 'Not signed in' });
          return;
        }
        req.user = account;
        next();
      } catch (error) {
        telemetry.captureException(error, { event: 'session lookup failed' });
        console.error('Failed to resolve the session:', error instanceof Error ? error.message : error);
        res.status(500).json({ message: 'Authentication failed' });
      }
    },

    // A revoked or not yet approved account cannot keep pulling its own configs; the panel shows it a holding screen.
    requireApproved(req, res, next) {
      if (req.user?.status !== 'approved') {
        res.status(403).json({ message: 'Your account is not active.' });
        return;
      }
      next();
    },

    requireAdmin(req, res, next) {
      if (req.user?.role !== 'admin') {
        res.status(403).json({ message: 'Admin privileges required' });
        return;
      }
      next();
    },
  };
}
