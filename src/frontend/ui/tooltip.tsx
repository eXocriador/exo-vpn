import { cloneElement, useEffect, useId, type FocusEvent, type HTMLAttributes, type PointerEvent, type ReactElement } from 'react';

export interface TooltipProps {
  /** Empty (`null`, `undefined`, `''`): no hint, the control alone — for a hint that exists only in some states. */
  text: string | number | null | undefined | false;
  /** The control or value itself: one DOM element. */
  children: ReactElement<HTMLAttributes<HTMLElement>>;
}

// Native popover and one node at a time, no positioning library: hints are all over the shell, so this sits in the
// entry chunk and its budget.
// No Tailwind here: the look is the `.tooltip` rule in styles/base.css, not the template's utility classes.
const CLASS = 'tooltip';
const DELAY = 400;
const GAP = 6;
const EDGE = 8;

let shown: { id: string; anchor: Element; tip: HTMLElement } | null = null;
let pending: { id: string; timer: number } | null = null;
let closing = 0;

const onKey = (e: KeyboardEvent) => e.key === 'Escape' && hide();

function hide() {
  clearTimeout(closing);
  if (pending) clearTimeout(pending.timer);
  pending = null;
  if (!shown) return;
  if (shown.anchor.getAttribute('aria-describedby') === shown.id) shown.anchor.removeAttribute('aria-describedby');
  shown.tip.remove();
  shown = null;
  removeEventListener('scroll', hide, true);
  removeEventListener('keydown', onKey, true);
}

/** Above the anchor, below it when there is no room, never past the screen's edge. */
function place(anchor: Element, tip: HTMLElement) {
  const a = anchor.getBoundingClientRect();
  const { offsetWidth: w, offsetHeight: h } = tip;
  const above = a.top - GAP - h;
  tip.style.top = `${above >= EDGE ? above : a.bottom + GAP}px`;
  tip.style.left = `${Math.max(EDGE, Math.min(a.left + (a.width - w) / 2, document.documentElement.clientWidth - w - EDGE))}px`;
}

function show(id: string, anchor: Element, text: string) {
  hide();
  if (!anchor.isConnected) return;
  const tip = document.createElement('div');
  tip.id = id;
  tip.setAttribute('role', 'tooltip');
  tip.popover = 'manual';
  tip.className = CLASS;
  tip.textContent = text;
  // The pointer may move onto the hint to read it.
  tip.addEventListener('pointerenter', () => clearTimeout(closing));
  tip.addEventListener('pointerleave', hide);
  // Inside a modal dialog the rest of the page is inert, so the hint lives in the dialog.
  (anchor.closest('dialog') ?? document.body).append(tip);
  tip.showPopover?.(); // jsdom has no popover API
  place(anchor, tip);
  if (!anchor.hasAttribute('aria-describedby')) anchor.setAttribute('aria-describedby', id);
  shown = { id, anchor, tip };
  addEventListener('scroll', hide, true);
  addEventListener('keydown', onKey, true);
}

/** In place of `title=`: a hint on hover and keyboard focus that stays inside the screen. An icon-only control still needs its `aria-label`. */
export function Tooltip({ text, children }: TooltipProps) {
  const id = useId();
  const value = text === null || text === undefined || text === false ? '' : String(text);

  // A hint that is open follows its text (Copy → Copied) and leaves with its element.
  useEffect(() => {
    if (shown?.id !== id) return;
    if (!value) return hide();
    shown.tip.textContent = value;
    place(shown.anchor, shown.tip);
  }, [id, value]);
  useEffect(
    () => () => {
      if (shown?.id === id || pending?.id === id) hide();
    },
    [id],
  );

  // The element keeps its place in the tree with or without a hint, so it is never remounted when one appears.
  const own = children.props;
  return cloneElement(children, {
    onPointerEnter: (e: PointerEvent<HTMLElement>) => {
      own.onPointerEnter?.(e);
      if (!value || e.pointerType === 'touch') return;
      if (shown?.id === id) return void clearTimeout(closing);
      const anchor = e.currentTarget;
      hide();
      pending = { id, timer: window.setTimeout(() => show(id, anchor, value), DELAY) };
    },
    onPointerLeave: (e: PointerEvent<HTMLElement>) => {
      own.onPointerLeave?.(e);
      if (pending?.id === id) hide();
      else if (shown?.id === id) closing = window.setTimeout(hide, 100);
    },
    onPointerDown: (e: PointerEvent<HTMLElement>) => {
      own.onPointerDown?.(e);
      hide();
    },
    // Only a keyboard focus opens it: a dialog that focuses its close button after a click must not show a hint.
    onFocus: (e: FocusEvent<HTMLElement>) => {
      own.onFocus?.(e);
      if (value && e.target.matches(':focus-visible')) show(id, e.currentTarget, value);
    },
    onBlur: (e: FocusEvent<HTMLElement>) => {
      own.onBlur?.(e);
      if (shown?.id === id) hide();
    },
  });
}
