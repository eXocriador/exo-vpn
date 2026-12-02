import { useCallback, useSyncExternalStore } from 'react';
import { readStored, removeStored, writeStored } from './storage';

/**
 * Light and dark. public/theme.js paints the first frame with the same rule;
 * this module owns every change after load. Colours live in styles/tokens.css.
 */

export type ThemeMode = 'system' | 'light' | 'dark';
export type Theme = 'light' | 'dark';

export const THEME_KEY = 'theme';
export const THEME_MODES: ThemeMode[] = ['system', 'light', 'dark'];
/** --bg-base of each theme, for the browser bar. */
export const THEME_COLOR: Record<Theme, string> = { light: '#f2f3f5', dark: '#0b0c0e' };

const LIGHT_QUERY = '(prefers-color-scheme: light)';

export function readMode(): ThemeMode {
  const stored = readStored(THEME_KEY);
  return stored === 'light' || stored === 'dark' ? stored : 'system';
}

/** Dark unless the device asks for light: dark is the panel's own face. */
export function resolveTheme(mode: ThemeMode, deviceLight: boolean): Theme {
  if (mode === 'system') return deviceLight ? 'light' : 'dark';
  return mode;
}

function deviceLight(): boolean {
  try {
    return window.matchMedia(LIGHT_QUERY).matches;
  } catch {
    return false;
  }
}

function paint(mode: ThemeMode): void {
  const theme = resolveTheme(mode, deviceLight());
  const root = document.documentElement;
  root.setAttribute('data-theme', theme);
  root.setAttribute('data-theme-mode', mode);
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', THEME_COLOR[theme]);
}

const listeners = new Set<() => void>();
let current: ThemeMode | null = null;
/** What is painted (or about to be: a view transition paints a frame later). */
let shown: Theme | null = null;

function getMode(): ThemeMode {
  if (current === null) current = readMode();
  return current;
}

function getShown(): Theme {
  if (shown === null) shown = resolveTheme(getMode(), deviceLight());
  return shown;
}

function notify(): void {
  shown = resolveTheme(getMode(), deviceLight());
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function reducedMotion(): boolean {
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return true;
  }
}

/** Stores the choice (System clears it) and repaints, crossfading where the browser can. */
export function setMode(mode: ThemeMode): void {
  if (mode === 'system') removeStored(THEME_KEY);
  else writeStored(THEME_KEY, mode);
  current = mode;

  const doc = document as Document & { startViewTransition?: (update: () => void) => unknown };
  if (typeof doc.startViewTransition === 'function' && !reducedMotion()) {
    doc.startViewTransition(() => paint(mode));
  } else {
    paint(mode);
  }
  notify();
}

/**
 * Follows the device while the mode is System, and another tab's choice
 * (the storage event). Called once from main.tsx.
 */
export function watchTheme(): void {
  try {
    window.matchMedia(LIGHT_QUERY).addEventListener('change', () => {
      if (getMode() !== 'system') return;
      paint('system');
      notify();
    });
  } catch {
    // No matchMedia: the first paint's theme stays.
  }
  window.addEventListener('storage', (event) => {
    if (event.key !== THEME_KEY && event.key !== null) return;
    current = readMode();
    paint(current);
    notify();
  });
}

/** The theme on screen, light or dark, whatever the mode. */
export function useShownTheme(): Theme {
  return useSyncExternalStore(subscribe, getShown, () => 'dark' as Theme);
}

export function useThemeMode(): [ThemeMode, (mode: ThemeMode) => void] {
  const mode = useSyncExternalStore(subscribe, getMode, () => 'system' as ThemeMode);
  const set = useCallback((next: ThemeMode) => setMode(next), []);
  return [mode, set];
}
