/**
 * Light and dark themes: the tokens, the
 * pre-paint script and the theme module. No browser: CSS is read as text,
 * public/theme.js runs in a vm with a fake document.
 */
import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const FRONT = path.join(__dirname, '../src/frontend');
const read = (rel: string) => fs.readFileSync(path.join(FRONT, rel), 'utf8');

/* ------------------------------------------------------------ tokens -- */

function block(css: string, selector: string): Record<string, string> {
  const start = css.indexOf(`${selector} {`);
  assert.ok(start >= 0, `${selector} block in tokens.css`);
  const body = css.slice(start + selector.length + 2, css.indexOf('\n}', start));
  const out: Record<string, string> = {};
  for (const m of body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) out[m[1]] = m[2].trim();
  return out;
}

const tokensCss = read('styles/tokens.css');
const darkOnly = block(tokensCss, ':root');
const lightOnly = block(tokensCss, ':root[data-theme="light"]');
const THEMES = { dark: darkOnly, light: { ...darkOnly, ...lightOnly } };

type RGBA = [number, number, number, number];

function parse(value: string): RGBA {
  const hex = value.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (hex) {
    const h = hex[1].length === 3 ? [...hex[1]].map((c) => c + c).join('') : hex[1];
    return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16)).concat(1) as RGBA;
  }
  const fn = value.match(/^rgba?\(([^)]+)\)$/);
  if (fn) {
    const [r, g, b, a = '1'] = fn[1].split(',').map((p) => p.trim());
    return [Number(r), Number(g), Number(b), Number(a)];
  }
  throw new Error(`not a colour: ${value}`);
}

function over(top: RGBA, under: RGBA): RGBA {
  const a = top[3];
  return [0, 1, 2].map((i) => top[i] * a + under[i] * (1 - a)).concat(1) as RGBA;
}

function luminance([r, g, b]: RGBA): number {
  const lin = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

/** Contrast of `fg` on `bg`, where bg may be a stack of tokens (top first) over the page. */
function contrast(theme: Record<string, string>, fg: string, ...bg: string[]): number {
  let base = parse(theme['--bg-base']);
  for (const layer of [...bg].reverse()) base = over(parse(theme[layer]), base);
  const front = over(parse(theme[fg]), base);
  const [hi, lo] = [luminance(front), luminance(base)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

const SURFACES = [['--bg-base'], ['--bg-surface'], ['--bg-surface-2'], ['--bg-inset', '--bg-surface'], ['--bg-input', '--bg-surface']];

describe('contrast in both themes', () => {
  for (const [name, theme] of Object.entries(THEMES)) {
    test(`${name}: body text 7:1, secondary text 4.5:1 on every surface`, () => {
      for (const bg of SURFACES) {
        assert.ok(contrast(theme, '--text', ...bg) >= 7, `--text on ${bg}`);
        for (const fg of ['--text-muted', '--text-dim']) {
          const ratio = contrast(theme, fg, ...bg);
          assert.ok(ratio >= 4.5, `${fg} on ${bg}: ${ratio.toFixed(2)}`);
        }
      }
    });

    test(`${name}: accent and status colours read as text 4.5:1`, () => {
      const pairs: [string, string[]][] = [
        ['--accent', ['--bg-surface']],
        ['--accent', ['--bg-base']],
        ['--accent', ['--accent-soft', '--bg-surface']],
        ['--danger', ['--bg-surface']],
        ['--danger', ['--danger-soft', '--bg-surface']],
        ['--warn', ['--bg-surface']],
        ['--warn', ['--warn-soft', '--bg-inset', '--bg-surface']],
        ['--info', ['--bg-surface']],
        ['--text', ['--danger-soft', '--bg-surface']],
        ['--text', ['--accent-soft', '--bg-surface']],
        ['--text', ['--info-soft', '--bg-surface']],
      ];
      for (const [fg, bg] of pairs) {
        const ratio = contrast(theme, fg, ...bg);
        assert.ok(ratio >= 4.5, `${fg} on ${bg.join(' over ')}: ${ratio.toFixed(2)}`);
      }
    });

    test(`${name}: ink on filled buttons 4.5:1 at rest, hover and press`, () => {
      for (const bg of ['--accent', '--accent-hover', '--accent-active']) {
        const ratio = contrast(theme, '--accent-ink', bg);
        assert.ok(ratio >= 4.5, `--accent-ink on ${bg}: ${ratio.toFixed(2)}`);
      }
      for (const bg of ['--danger', '--danger-hover']) {
        const ratio = contrast(theme, '--danger-ink', bg);
        assert.ok(ratio >= 4.5, `--danger-ink on ${bg}: ${ratio.toFixed(2)}`);
      }
    });

    test(`${name}: input boundary, focused input and focus ring 3:1`, () => {
      for (const bg of [['--bg-surface'], ['--bg-inset', '--bg-surface']]) {
        const ratio = contrast(theme, '--border-control', ...bg);
        assert.ok(ratio >= 3, `--border-control on ${bg}: ${ratio.toFixed(2)}`);
      }
      for (const bg of [['--bg-base'], ['--bg-surface']]) {
        const ratio = contrast(theme, '--accent', ...bg);
        assert.ok(ratio >= 3, `focus outline on ${bg}: ${ratio.toFixed(2)}`);
      }
      // Status dots, the lag chip outline and the limits rule carry meaning without text: 3:1.
      for (const bg of [['--bg-surface'], ['--bg-inset', '--bg-surface']]) {
        const ratio = contrast(theme, '--warn-mark', ...bg);
        assert.ok(ratio >= 3, `--warn-mark on ${bg}: ${ratio.toFixed(2)}`);
      }
      // A focused input drops the outline for this border: it must not get fainter than at rest.
      for (const bg of [['--bg-surface'], ['--bg-inset', '--bg-surface']]) {
        const ratio = contrast(theme, '--border-focus', ...bg);
        assert.ok(ratio >= 3, `--border-focus on ${bg}: ${ratio.toFixed(2)}`);
      }
    });
  }
});

describe('every colour is a token, in both themes', () => {
  const COLOUR = /#[0-9a-f]{3,8}\b|\b(rgba?|hsla?|oklch)\(/i;

  test('no colour literal outside tokens.css', () => {
    const files = [
      ...fs.readdirSync(path.join(FRONT, 'styles')).filter((f) => f.endsWith('.css') && f !== 'tokens.css').map((f) => `styles/${f}`),
      ...fs.readdirSync(path.join(FRONT, 'components')).map((f) => `components/${f}`),
      'App.tsx',
      'index.css',
    ];
    const hits = files.flatMap((rel) =>
      read(rel)
        .split('\n')
        .map((line, i) => ({ rel, line: i + 1, text: line }))
        .filter(({ text }) => COLOUR.test(text))
    );
    assert.deepEqual(hits, []);
  });

  test('every colour token of dark is redefined for light, and light adds none', () => {
    const colourish = (v: string) => /#[0-9a-f]{3,8}\b|rgba?\(|url\(/i.test(v);
    const needs = Object.keys(darkOnly).filter((k) => colourish(darkOnly[k]));
    assert.deepEqual(needs.filter((k) => !(k in lightOnly)), []);
    assert.deepEqual(Object.keys(lightOnly).filter((k) => k !== 'color-scheme' && !(k in darkOnly)), []);
  });

  test('the QR code stays on white in both themes', () => {
    assert.equal(THEMES.dark['--qr-paper'], '#ffffff');
    assert.equal(THEMES.light['--qr-paper'], '#ffffff');
  });
});

/* ------------------------------------------------- pre-paint script -- */

interface FakeEnv {
  stored?: string | null;
  storageThrows?: boolean;
  deviceLight?: boolean;
}

function runThemeJs(env: FakeEnv) {
  const attrs: Record<string, string> = {};
  const meta = { content: '', setAttribute: (_: string, v: string) => (meta.content = v) };
  const sandbox = {
    localStorage: {
      getItem: (key: string) => {
        if (env.storageThrows) throw new Error('SecurityError');
        return key === 'theme' ? (env.stored ?? null) : null;
      },
    },
    window: { matchMedia: (q: string) => ({ matches: q.includes('light') && Boolean(env.deviceLight) }) },
    document: {
      documentElement: { setAttribute: (k: string, v: string) => (attrs[k] = v) },
      querySelector: () => meta,
    },
  };
  vm.runInNewContext(read('public/theme.js'), sandbox);
  return { theme: attrs['data-theme'], mode: attrs['data-theme-mode'], meta: meta.content };
}

describe('/ first paint', () => {
  test('a light device with nothing chosen paints light', () => {
    assert.equal(runThemeJs({ deviceLight: true }).theme, 'light');
  });

  test('a dark device, or one with no preference, paints dark', () => {
    assert.equal(runThemeJs({ deviceLight: false }).theme, 'dark');
  });

  test('a stored choice wins over the device before first paint', () => {
    assert.deepEqual(runThemeJs({ stored: 'light', deviceLight: false }), {
      theme: 'light',
      mode: 'light',
      meta: '#f2f3f5',
    });
    assert.equal(runThemeJs({ stored: 'dark', deviceLight: true }).theme, 'dark');
  });

  test('storage that throws or holds junk falls back to the device', () => {
    assert.equal(runThemeJs({ storageThrows: true, deviceLight: true }).theme, 'light');
    assert.equal(runThemeJs({ stored: 'purple', deviceLight: true }).mode, 'system');
  });

  test('the script is a blocking classic script in <head>, before the app', () => {
    const html = read('index.html');
    const head = html.slice(0, html.indexOf('</head>'));
    const tag = head.match(/<script[^>]*src="\/theme\.js"[^>]*>/);
    assert.ok(tag, 'theme.js in <head>');
    assert.doesNotMatch(tag[0], /\b(async|defer|type="module")\b/);
    assert.ok(html.indexOf('/theme.js') < html.indexOf('type="module"'));
  });

  test('theme-color matches --bg-base of each theme', async () => {
    const { THEME_COLOR } = await import('../src/frontend/lib/theme');
    assert.equal(THEME_COLOR.dark, THEMES.dark['--bg-base']);
    assert.equal(THEME_COLOR.light, THEMES.light['--bg-base']);
    assert.match(read('public/theme.js'), new RegExp(`'${THEME_COLOR.light}' : '${THEME_COLOR.dark}'`));
  });
});

/* ------------------------------------------------------ theme module -- */

describe('/ changes after load', () => {
  const store = new Map<string, string>();
  const attrs: Record<string, string> = {};
  const media = { light: false, listeners: [] as (() => void)[] };

  beforeEach(() => {
    store.clear();
    for (const k of Object.keys(attrs)) delete attrs[k];
    media.listeners = [];
    const g = globalThis as Record<string, unknown>;
    g.localStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
      removeItem: (k: string) => store.delete(k),
    };
    g.window = {
      matchMedia: (q: string) => ({
        matches: q.includes('light') ? media.light : false,
        addEventListener: (_: string, fn: () => void) => media.listeners.push(fn),
      }),
      addEventListener: () => {},
    };
    g.document = {
      documentElement: { setAttribute: (k: string, v: string) => (attrs[k] = v) },
      querySelector: () => null,
    };
  });

  test('picking Light or Dark stores it; System clears it', async () => {
    const theme = await import('../src/frontend/lib/theme');
    theme.setMode('light');
    assert.equal(store.get('theme'), 'light');
    assert.equal(attrs['data-theme'], 'light');
    assert.equal(theme.readMode(), 'light');

    theme.setMode('dark');
    assert.equal(store.get('theme'), 'dark');
    assert.equal(attrs['data-theme'], 'dark');

    media.light = true;
    theme.setMode('system');
    assert.equal(store.has('theme'), false);
    assert.equal(attrs['data-theme'], 'light');
    assert.equal(theme.readMode(), 'system');
  });

  test('theme.js reads the key lib/theme.ts writes', async () => {
    const theme = await import('../src/frontend/lib/theme');
    theme.setMode('light');
    assert.equal(runThemeJs({ stored: store.get('theme'), deviceLight: false }).theme, 'light');
  });

  test('with System, the panel follows the device without a reload; a pinned theme does not', async () => {
    const theme = await import('../src/frontend/lib/theme');
    theme.setMode('system');
    theme.watchTheme();
    media.light = true;
    media.listeners.forEach((fn) => fn());
    assert.equal(attrs['data-theme'], 'light');
    media.light = false;
    media.listeners.forEach((fn) => fn());
    assert.equal(attrs['data-theme'], 'dark');

    theme.setMode('light');
    media.listeners.forEach((fn) => fn());
    assert.equal(attrs['data-theme'], 'light');
  });

  test('resolveTheme: dark unless the device asks for light', async () => {
    const { resolveTheme } = await import('../src/frontend/lib/theme');
    assert.equal(resolveTheme('system', true), 'light');
    assert.equal(resolveTheme('system', false), 'dark');
    assert.equal(resolveTheme('dark', true), 'dark');
    assert.equal(resolveTheme('light', false), 'light');
  });
});
