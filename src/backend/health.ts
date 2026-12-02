import { Router } from 'express';
import db from './db';
import wg from './wireguard';
import xray from './xray';
import { messageOf } from './errors';

const health = Router();

const VERSION = process.env.APP_VERSION || 'dev';

type Check = 'ok' | 'fail' | 'skip';

// Production images bundle both `wg` and `xray` binaries, so mock mode in production indicates a broken image.
const missingBinary = (): Check => (process.env.NODE_ENV === 'production' ? 'fail' : 'skip');

async function probe(fn: () => Promise<unknown>): Promise<Check> {
  try {
    await fn();
    return 'ok';
  } catch (error) {
    console.error('[health/ready]', messageOf(error));
    return 'fail';
  }
}

health.get('/health/live', (_req, res) => {
  res.json({ status: 'ok', version: VERSION, checks: {} });
});

health.get('/health/ready', async (_req, res) => {
  const [database, wireguard, reality] = await Promise.all([
    // Query a real table rather than `SELECT 1` to catch an empty or mis-mounted volume.
    probe(() => db.get('SELECT count(*) AS c FROM peers')),
    wg.mockMode ? Promise.resolve(missingBinary()) : probe(async () => {
      if (!(await wg.interfaceUp())) throw new Error(`interface ${wg.interfaceName} is down`);
    }),
    xray.mockMode ? Promise.resolve(missingBinary()) : probe(async () => {
      await xray.apiReachable();
    }),
  ]);

  const checks = { db: database, wg: wireguard, xray: reality };
  const ok = Object.values(checks).every((state) => state !== 'fail');

  res.status(ok ? 200 : 503).json({ status: ok ? 'ok' : 'fail', version: VERSION, checks });
});

export default health;
