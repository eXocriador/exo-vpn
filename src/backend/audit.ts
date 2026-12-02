import db from './db';

export type AuditAction =
  | 'peer.lag'
  | 'peer.status'
  | 'user.status'
  | 'user.delete'
  | 'settings.update'
  | 'auth.local.success'
  | 'auth.local.failure'
  | 'auth.local.password';

export interface AuditEntry {
  actorId: string | null;
  action: AuditAction;
  target?: string | null;
  detail?: Record<string, unknown>;
}

/** One JSON line on stdout. Values must never include secrets: callers pass ids, levels and field names only. */
export function auditLine(entry: AuditEntry): void {
  console.log(JSON.stringify({ audit: entry.action, actor: entry.actorId, target: entry.target ?? null, ...entry.detail }));
}

/** An admin or sign-in action: a row in `audit_log` plus the log line. */
export async function audit(entry: AuditEntry): Promise<void> {
  auditLine(entry);
  await db.run('INSERT INTO audit_log (at, actor_id, action, target, detail) VALUES (?, ?, ?, ?, ?)', [
    Math.floor(Date.now() / 1000),
    entry.actorId,
    entry.action,
    entry.target ?? null,
    entry.detail ? JSON.stringify(entry.detail) : null,
  ]);
}
