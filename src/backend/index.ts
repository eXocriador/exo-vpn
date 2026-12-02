import './umask';
import 'dotenv/config';
import { ConfigError, loadConfig, type Config } from './config';
import db from './db';
import wg from './wireguard';
import xray from './xray';
import traffic from './traffic';
import { setupTelemetry } from './telemetry';
import { ensureLocalAdmin } from './auth/local';
import { createOidc } from './auth/oidc';
import { endDisabledSessions } from './auth/session';
import { createApp } from './app';
import { configureHost } from './egress';
import { messageOf } from './errors';

let config: Config;
try {
  config = loadConfig();
} catch (error) {
  if (!(error instanceof ConfigError)) throw error;
  console.error(`Configuration error: ${error.message}`);
  process.exit(1);
}

async function main(config: Config) {
  const telemetry = setupTelemetry({ dsn: config.sentryDsn ?? undefined, version: config.version });
  xray.configure({ apiAddr: config.xrayApiAddr, self: config.realitySelf });
  configureHost(config.host);

  // The schema and both data planes settle before the socket opens: a request mid-migration would read a half-built table.
  await db.migrate();
  await endDisabledSessions({ local: config.local !== null, oidc: config.oidc !== null });
  if (config.local) await ensureLocalAdmin(config.local);
  await wg.initServerSettings();
  try {
    await wg.syncConfigFile();
    await wg.bringUpInterface();
  } catch (error) {
    console.error('Failed to bring up WireGuard:', error instanceof Error ? error.message : error);
  }
  try {
    await xray.initSettings();
    // Adoption reads an operator-written config.json, so it runs before the first sync rewrites the file.
    const admin = await db.get<{ id: string }>("SELECT id FROM users WHERE role = 'admin' ORDER BY created_at ASC LIMIT 1");
    if (admin) await xray.adoptLegacyClients(admin.id);
    await xray.syncConfigFile();
  } catch (error) {
    console.error('Failed to bring up Xray:', error instanceof Error ? error.message : error);
  }
  // Last: the first tick reads both planes and expects them settled.
  traffic.start();

  const onError = (error: unknown, event: string) => {
    console.error(`${event}:`, messageOf(error));
    telemetry.captureException(error, { event });
  };
  const oidc = config.oidc ? createOidc(config.oidc, config.sessionSecret!, onError) : null;
  const app = await createApp(config, telemetry, oidc);

  // Xray is a child process: it dies with us, but only if asked.
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, () => {
      traffic.stop();
      void xray.stop().finally(() => process.exit(0));
    });
  }

  app.listen(config.port, () => console.log(`Panel listening on port ${config.port}`));
}

main(config).catch((error) => {
  console.error('Start-up failed:', error instanceof Error ? error.message : error);
  process.exit(1);
});
