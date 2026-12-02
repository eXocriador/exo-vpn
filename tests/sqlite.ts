import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

/** Opens the instance's SQLite file next to the running server; waits on a lock rather than failing. */
export function openDb(file: string) {
  const db = new DatabaseSync(file);
  db.exec('PRAGMA busy_timeout = 5000');
  return {
    run: (sql: string, params: unknown[] = []) => void db.prepare(sql).run(...(params as SQLInputValue[])),
    get: <R>(sql: string, params: unknown[] = []) => db.prepare(sql).get(...(params as SQLInputValue[])) as R,
    all: <R>(sql: string, params: unknown[] = []) => db.prepare(sql).all(...(params as SQLInputValue[])) as R[],
    close: () => db.close(),
  };
}
