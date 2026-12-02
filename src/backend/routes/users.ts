import { Router } from 'express';
import db from '../db';
import { audit } from '../audit';
import type { Guards } from '../auth/middleware';
import { eraseUser, setUserStatus } from '../services/users';
import { failed } from './errors';

const STATUSES = ['pending', 'approved', 'rejected'] as const;

export function userRoutes(guards: Guards): Router {
  const router = Router();
  const admin = [guards.authenticate, guards.requireApproved, guards.requireAdmin];

  router.get('/api/admin/users', ...admin, async (_req, res) => {
    try {
      res.json(await db.all('SELECT id, username, role, status, auth, created_at FROM users ORDER BY created_at DESC'));
    } catch (error) {
      failed(res, error, 'Failed to retrieve users');
    }
  });

  router.put('/api/admin/users/:id', ...admin, async (req, res) => {
    try {
      const id = String(req.params.id);
      const { status, role } = req.body ?? {};
      // Roles come from the identity provider's claim (or are fixed: the local account is the admin).
      if (role !== undefined) return res.status(400).json({ message: 'Roles come from the identity provider' });
      if (!STATUSES.includes(status)) return res.status(400).json({ message: 'Invalid account status' });

      const target = await db.get<{ auth: string }>('SELECT auth FROM users WHERE id = ?', [id]);
      if (!target) return res.status(404).json({ message: 'User not found' });
      if (id === req.user!.id) return res.status(400).json({ message: 'You cannot change your own account status' });
      if (target.auth === 'local') return res.status(400).json({ message: 'The local admin account cannot be changed here' });

      await setUserStatus(id, status);
      await audit({ actorId: req.user!.id, action: 'user.status', target: id, detail: { status } });
      res.json({ message: 'User updated successfully' });
    } catch (error) {
      failed(res, error, 'Failed to update user');
    }
  });

  router.delete('/api/admin/users/:id', ...admin, async (req, res) => {
    try {
      const id = String(req.params.id);
      if (id === req.user!.id) return res.status(400).json({ message: 'You cannot delete your own admin account' });
      const target = await db.get<{ auth: string }>('SELECT auth FROM users WHERE id = ?', [id]);
      if (!target) return res.status(404).json({ message: 'User not found' });
      if (target.auth === 'local') return res.status(400).json({ message: 'The local admin account cannot be deleted' });

      await eraseUser(id);
      await audit({ actorId: req.user!.id, action: 'user.delete', target: id });
      res.json({ message: 'User and associated VPN profiles deleted successfully' });
    } catch (error) {
      failed(res, error, 'Failed to delete user');
    }
  });

  return router;
}
