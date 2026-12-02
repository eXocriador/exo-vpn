// Usage, inside the container: node dist/backend/reset-admin-password.js
// Prints a new password for the local admin and ends that account's sessions.
import './umask';
import 'dotenv/config';
import { ConfigError, loadConfig } from './config';
import db from './db';
import { generatePassword, setAdminPassword } from './auth/local';

async function main(): Promise<number> {
  let local;
  try {
    local = loadConfig().local;
  } catch (error) {
    if (error instanceof ConfigError) {
      console.error(`Configuration error: ${error.message}`);
      return 1;
    }
    throw error;
  }
  if (!local) {
    console.error('Local sign-in is off (LOCAL_LOGIN=false): there is no local admin to reset.');
    return 1;
  }
  if (local.password) {
    console.error('ADMIN_PASSWORD is set: change it there and restart; the next start applies it.');
    return 1;
  }

  await db.migrate();
  const account = await db.get<{ id: string; username: string }>("SELECT id, username FROM users WHERE auth = 'local'");
  if (!account) {
    console.error('No local admin exists yet: start the panel once and it creates one.');
    return 1;
  }
  const password = generatePassword();
  await setAdminPassword(account.id, password, null);
  console.log(`New password for "${account.username}": ${password}`);
  console.log('Every session of this account has been ended.');
  await db.close();
  return 0;
}

main().then(
  (code) => process.exit(code),
  (error) => {
    console.error('Reset failed:', error instanceof Error ? error.message : error);
    process.exit(1);
  },
);
