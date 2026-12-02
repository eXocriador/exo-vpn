/**
 * localStorage that cannot throw.
 *
 * Browsers do not merely return null when storage is unavailable -- Safari in
 * private mode and a "block all cookies" setting both make every access throw,
 * and so does a full quota on write. An unguarded read at module scope takes
 * the whole panel down before anything can render, which is a blank page over
 * a preference nobody would miss.
 *
 * Losing the value is fine: the language falls back to the browser's own
 * preference.
 */

export function readStored(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function writeStored(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Nothing to do about it, and nothing worth interrupting the user for.
  }
}

export function removeStored(key: string): void {
  try {
    localStorage.removeItem(key);
  } catch {
    // Signing out must work even when the token cannot be cleared from disk;
    // the in-memory state is what gates the UI.
  }
}

export function clearStored(): void {
  try {
    localStorage.clear();
  } catch {
    // Called from the error screen, which must never throw on its way out.
  }
}
