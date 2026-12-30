import { useEffect } from 'react';
import type { RefObject } from 'react';

interface DialogEntry {
  element: HTMLElement;
  opener: HTMLElement | null;
}

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'area[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  'iframe',
  'object',
  'embed',
  '[tabindex]:not([tabindex="-1"])',
  '[contenteditable]:not([contenteditable="false"])',
  'audio[controls]',
  'video[controls]',
  'summary'
].join(', ');

const dialogStack: DialogEntry[] = [];
const appliedInert = new Map<HTMLElement, boolean>();
let savedBodyOverflow: string | null = null;

function isLiveRegion(el: HTMLElement): boolean {
  const role = el.getAttribute('role');
  return Boolean(el.getAttribute('aria-live') || role === 'status' || role === 'alert');
}

function addSiblingInertTargets(from: HTMLElement, stopAt: HTMLElement, targets: Set<HTMLElement>): void {
  let cur: HTMLElement | null = from;
  while (cur && cur !== stopAt) {
    const parent: HTMLElement | null = cur.parentElement;
    if (!parent) break;
    for (const child of Array.from(parent.children)) {
      if (
        child !== cur &&
        child instanceof HTMLElement &&
        child.tagName !== 'SCRIPT' &&
        child.tagName !== 'STYLE' &&
        !child.hasAttribute('data-folio-select-listbox') &&
        !isLiveRegion(child) &&
        !child.contains(from)
      ) {
        targets.add(child);
      }
    }
    cur = parent;
  }
}

/** Keeps body scroll lock and background `inert` state in sync with the active dialog stack. */
function syncDialogStack(): void {
  if (typeof document === 'undefined') return;

  const nextInert = new Set<HTMLElement>();
  const top = dialogStack.length > 0 ? dialogStack[dialogStack.length - 1].element : null;

  if (top) {
    if (savedBodyOverflow === null) {
      savedBodyOverflow = document.body.style.overflow;
      document.body.style.overflow = 'hidden';
    }

    // Walk up to document.body so both #folio-app-shell (or sibling subtrees when a dialog
    // mounts inside it) and sibling overlays like <LibrarySlip /> become inert while keeping
    // live regions (toast) and ancestors of `top` active.
    addSiblingInertTargets(top, document.body, nextInert);

    // Any lower stacked dialog (e.g. EditBookSheet underneath ReaderSheet) becomes inert while covered.
    for (let i = 0; i < dialogStack.length - 1; i++) {
      const lower = dialogStack[i].element;
      if (lower !== top && !lower.contains(top)) {
        nextInert.add(lower);
      }
    }
  } else if (savedBodyOverflow !== null) {
    document.body.style.overflow = savedBodyOverflow;
    savedBodyOverflow = null;
  }

  // Restore elements no longer covered before applying inert to newly covered elements.
  for (const [el, prev] of Array.from(appliedInert.entries())) {
    if (!nextInert.has(el)) {
      el.inert = prev;
      appliedInert.delete(el);
    }
  }
  for (const el of nextInert) {
    if (!appliedInert.has(el)) {
      appliedInert.set(el, el.inert);
      el.inert = true;
    }
  }
}

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  const nodes = container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR);
  const result: HTMLElement[] = [];
  for (const node of nodes) {
    if (node.tabIndex < 0) continue;
    if (node.hidden || node.matches(':disabled')) continue;
    if (node.closest('[hidden], [inert]')) continue;
    const style = window.getComputedStyle(node);
    if (style.display === 'none' || style.visibility === 'hidden') continue;
    if (node.getClientRects().length === 0) continue;
    result.push(node);
  }
  return result;
}

/**
 * Moves keyboard focus into a dialog when it opens, traps Tab/Shift+Tab inside
 * the topmost dialog, locks page scroll, marks covered background regions `inert`,
 * and restores focus to whatever opened the dialog when it closes.
 * The dialog's own element needs `tabIndex={-1}`.
 */
export function useDialogFocus(dialog: RefObject<HTMLElement | null>, active = true): void {
  useEffect(() => {
    if (!active) return;
    const el = dialog.current;
    if (!el) return;

    const activeEl = document.activeElement;
    const opener = activeEl instanceof HTMLElement && !el.contains(activeEl) ? activeEl : null;
    const entry: DialogEntry = { element: el, opener };

    dialogStack.push(entry);
    syncDialogStack();

    if (!el.contains(document.activeElement)) {
      el.focus({ preventScroll: true });
      if (document.activeElement !== el && !el.contains(document.activeElement)) {
        getFocusableElements(el)[0]?.focus({ preventScroll: true });
      }
    }

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.key !== 'Tab') return;
      if (dialogStack[dialogStack.length - 1] !== entry) return;

      const focusables = getFocusableElements(el);
      if (focusables.length === 0) {
        e.preventDefault();
        el.focus({ preventScroll: true });
        return;
      }

      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const current = document.activeElement as HTMLElement | null;

      if (!current || !el.contains(current)) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus({ preventScroll: true });
        return;
      }

      if (e.shiftKey) {
        if (current === first || current === el) {
          e.preventDefault();
          last.focus({ preventScroll: true });
        }
      } else if (current === last) {
        e.preventDefault();
        first.focus({ preventScroll: true });
      }
    };

    document.addEventListener('keydown', onKeyDown);

    return () => {
      document.removeEventListener('keydown', onKeyDown);
      const idx = dialogStack.indexOf(entry);
      const wasTop = idx === dialogStack.length - 1;
      if (idx !== -1) dialogStack.splice(idx, 1);

      // Un-inert the uncovered dialog or shell first so focus restoration succeeds.
      syncDialogStack();

      if (wasTop && opener && opener.isConnected && !opener.closest('[inert]')) {
        opener.focus({ preventScroll: true });
      }
    };
  }, [dialog, active]);
}
