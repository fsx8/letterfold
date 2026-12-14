/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/**
 * WP 2.16: the a11y floor for overlay sheets — focus stays inside the
 * sheet while it is open, and closing hands focus back to the control
 * that opened it. Used by the drafts composer, the keyboard map and the
 * WP 2.21 command palette. No dependency: a DOM walk + two-element memory.
 */

/** Focusable elements inside a root, DOM order. The Tiptap editor
 *  (contenteditable), inputs, selects, textareas, buttons, links and
 *  explicit [tabindex] all qualify; hidden elements (offsetParent null —
 *  display:none dropdown panels) drop out. */
export function focusablesIn(root: ParentNode): HTMLElement[] {
  const nodes = root.querySelectorAll<HTMLElement>(
    [
      "a[href]",
      "button:not([disabled])",
      "input:not([disabled]):not([type='hidden'])",
      "select:not([disabled])",
      "textarea:not([disabled])",
      "[contenteditable='true']",
      "[tabindex]:not([tabindex='-1'])",
    ].join(", "),
  );
  return [...nodes].filter(
    (el) => el.offsetParent !== null || el === document.activeElement,
  );
}

export interface FocusTrap {
  /** Remember the trigger (currently focused element) and optionally move
   *  focus to a specific control inside the sheet. */
  engage(root: HTMLElement, initial?: HTMLElement | null): void;
  /** Cycle Tab / Shift+Tab within the root. Call from the sheet's keydown;
   *  other keys pass through untouched. */
  cycle(event: KeyboardEvent): void;
  /** Restore focus to the element remembered at engage time (guarded —
   *  the trigger may have left the DOM meanwhile). */
  release(): void;
}

export function createFocusTrap(): FocusTrap {
  let root: HTMLElement | null = null;
  let restoreTarget: HTMLElement | null = null;

  return {
    engage(target: HTMLElement, initial?: HTMLElement | null) {
      root = target;
      restoreTarget =
        document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null;
      if (initial) initial.focus();
    },

    cycle(event: KeyboardEvent) {
      if (event.key !== "Tab" || !root) return;
      const items = focusablesIn(root);
      if (items.length === 0) return;
      const active = document.activeElement;
      const index = active instanceof HTMLElement ? items.indexOf(active) : -1;
      event.preventDefault();
      let next: HTMLElement;
      if (index === -1) {
        next = event.shiftKey ? items[items.length - 1]! : items[0]!;
      } else if (event.shiftKey) {
        next = items[(index - 1 + items.length) % items.length]!;
      } else {
        next = items[(index + 1) % items.length]!;
      }
      next.focus();
    },

    release() {
      const target = restoreTarget;
      root = null;
      restoreTarget = null;
      if (target && target.isConnected) target.focus({ preventScroll: true });
    },
  };
}
