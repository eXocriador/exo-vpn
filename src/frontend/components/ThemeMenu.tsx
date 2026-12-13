import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { Check, Monitor, Moon, Sun } from 'lucide-react';
import { useI18n } from '../i18n';
import { THEME_MODES, useShownTheme, useThemeMode, type ThemeMode } from '../lib/theme';
import { Tooltip } from '../ui/tooltip';

const ICON = { system: Monitor, light: Sun, dark: Moon } as const;
const LABEL = { system: 'theme.system', light: 'theme.light', dark: 'theme.dark' } as const;
/** The menu's exit in styles/menu.css; it stays mounted this long after closing. */
const EXIT_MS = 120;

/**
 * Theme picker: an icon button (the sun or moon on screen; its label names the mode), opening System / Light / Dark.
 * A menu rather than a three-way switch: the 390 px top bar has no room for one.
 */
export function ThemeMenu() {
  const { t } = useI18n();
  const [mode, setMode] = useThemeMode();
  const shown = useShownTheme();
  const [state, setState] = useState<'closed' | 'open' | 'closing'>('closed');
  const wrapRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([]);

  const close = (focusButton: boolean) => {
    setState((s) => (s === 'open' ? 'closing' : s));
    if (focusButton) buttonRef.current?.focus();
  };

  useEffect(() => {
    if (state !== 'closing') return;
    const id = window.setTimeout(() => setState('closed'), EXIT_MS);
    return () => window.clearTimeout(id);
  }, [state]);

  // Focus lands on the checked item when the menu opens, not on every mode change.
  useEffect(() => {
    if (state !== 'open') return;
    itemRefs.current[THEME_MODES.indexOf(mode)]?.focus();
    const onPointer = (event: PointerEvent) => {
      if (!wrapRef.current?.contains(event.target as Node)) close(false);
    };
    document.addEventListener('pointerdown', onPointer);
    return () => document.removeEventListener('pointerdown', onPointer);
    // `mode` is left out on purpose: focus moves when the menu opens, not when the mode changes.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [state]);

  const onMenuKey = (event: KeyboardEvent) => {
    const items = itemRefs.current.filter(Boolean) as HTMLButtonElement[];
    const at = items.indexOf(document.activeElement as HTMLButtonElement);
    const move = (to: number) => {
      event.preventDefault();
      items[(to + items.length) % items.length]?.focus();
    };
    if (event.key === 'ArrowDown') move(at + 1);
    else if (event.key === 'ArrowUp') move(at - 1);
    else if (event.key === 'Home') move(0);
    else if (event.key === 'End') move(items.length - 1);
    else if (event.key === 'Escape') {
      event.preventDefault();
      close(true);
    } else if (event.key === 'Tab') close(false);
  };

  const pick = (next: ThemeMode) => {
    setMode(next);
    close(true);
  };

  const Icon = ICON[shown];
  const name = `${t('theme.label')}: ${t(LABEL[mode])}`;

  return (
    <div className="theme-menu" ref={wrapRef}>
      <Tooltip text={name}>
        <button
          ref={buttonRef}
          type="button"
          className="btn btn-ghost btn-sm btn-icon"
          aria-haspopup="menu"
          aria-expanded={state === 'open'}
          aria-label={name}
          onClick={() => (state === 'open' ? close(false) : setState('open'))}
        >
          <Icon key={shown} size={15} className="theme-menu-glyph" aria-hidden="true" />
        </button>
      </Tooltip>

      {state !== 'closed' && (
        <div
          className={state === 'closing' ? 'menu is-closing' : 'menu'}
          role="menu"
          tabIndex={-1}
          aria-label={t('theme.label')}
          onKeyDown={onMenuKey}
        >
          {THEME_MODES.map((option, index) => {
            const OptionIcon = ICON[option];
            return (
              <button
                key={option}
                ref={(el) => {
                  itemRefs.current[index] = el;
                }}
                type="button"
                role="menuitemradio"
                aria-checked={mode === option}
                tabIndex={-1}
                className="menu-item"
                onClick={() => pick(option)}
              >
                <OptionIcon size={15} aria-hidden="true" />
                <span>{t(LABEL[option])}</span>
                {mode === option && <Check size={14} className="menu-item-check" aria-hidden="true" />}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
