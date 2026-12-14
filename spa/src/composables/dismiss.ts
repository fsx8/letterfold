/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/**
 * `v-dismiss` — the shared dismissal mechanism for every floating surface
 * (second external review round, 2026-11-28, finding 1). A daisyUI
 * `<details class="dropdown">` only toggles on its own summary, so panels
 * used to sit open behind the composer overlay and the command palette
 * while every component rolled its own partial close logic. One directive
 * closes them consistently:
 *
 *  (a) any pointerdown outside the popover closes it (capture phase, so
 *      the click still lands where it was meant — e.g. on another trigger);
 *  (b) Escape closes the most recently OPENED panel and hands focus back
 *      to its trigger (the operators-help pattern) — after yielding to the
 *      overlays that own the keyboard first (composer, palette, shortcuts,
 *      rail drawer, phone reader), mirroring App.vue's Escape chain. The
 *      listener lives on `document`, one level BELOW App.vue's window
 *      handler: closing a panel consumes the Escape, so a second press is
 *      what reaches the app's own chain (clear selection, close drawer…);
 *  (c) a view or register-scope change closes every open panel — a panel
 *      must never float over content it no longer describes.
 *
 * Usage: `v-dismiss` on the `<details class="dropdown">` root. Components
 * keep their own close-after-action helpers (a picked folder closes the
 * menu) — the directive owns the dismissal UX.
 *
 * The scope-change watchers run in a DETACHED effectScope created at module
 * level: directive hooks run during a component's mount, and a plain
 * `watch()` there could bind to that component's scope and be silently
 * disposed on its unmount. The app-lifetime scope cannot be.
 */

import { effectScope, watch, type Directive } from "vue";
import { useAccountsStore } from "../stores/accounts";
import { useComposeStore } from "../stores/compose";
import { useUiStore } from "../stores/ui";

const tracked = new Set<HTMLDetailsElement>();
/** The panel Escape answers: the most recently OPENED one. */
let topMost: HTMLDetailsElement | null = null;
let installed = false;

function close(el: HTMLDetailsElement, focusBack: boolean) {
  if (!el.open) return;
  el.removeAttribute("open");
  if (focusBack) {
    (el.querySelector(":scope > summary") as HTMLElement | null)?.focus();
  }
}

function closeAll() {
  for (const el of [...tracked]) close(el, false);
}

/** True while an overlay owns the keyboard — exactly App.vue's Escape
 *  chain (composer → palette → shortcuts → rail drawer → phone reader).
 *  P5 item 21 (A11): an open dropdown INSIDE the phone reader is the
 *  exception — it closes on Escape BEFORE the reader's back action, so
 *  a panel under the reader section exempts its own Escape from the
 *  blanket phone-reader claim (the next press reaches the back action). */
function overlayOwnsKeyboard(target: EventTarget | null): boolean {
  const ui = useUiStore();
  const compose = useComposeStore();
  if (
    ui.phoneView === "reader" &&
    target instanceof Node &&
    ui.activeView === "mail"
  ) {
    const reader = document.querySelector(
      'section[aria-label="Message reader"]',
    );
    if (reader?.contains(target)) return false;
  }
  return (
    compose.open ||
    ui.paletteOpen ||
    ui.shortcutsOpen ||
    ui.railDrawerOpen ||
    ui.phoneView === "reader"
  );
}

function onDocumentPointerdown(event: PointerEvent) {
  if (tracked.size === 0) return;
  const target = event.target as Node | null;
  if (!target) return;
  for (const el of [...tracked]) {
    if (el.open && !el.contains(target)) close(el, false);
  }
}

function onDocumentKeydown(event: KeyboardEvent) {
  if (event.key !== "Escape" || tracked.size === 0) return;
  if (overlayOwnsKeyboard(event.target)) return;
  const open = [...tracked].filter((el) => el.open);
  if (open.length === 0) return;
  const target =
    topMost && open.includes(topMost) ? topMost : open[open.length - 1]!;
  event.preventDefault();
  event.stopPropagation();
  close(target, true);
}

function onToggle(event: Event) {
  const el = event.currentTarget as HTMLDetailsElement;
  if (el.open) topMost = el;
}

/** Installed once, on the first mounted element (Pinia is active there). */
function install() {
  if (installed) return;
  installed = true;
  document.addEventListener("pointerdown", onDocumentPointerdown, true);
  document.addEventListener("keydown", onDocumentKeydown);
  // (c) view / scope changes: the rail switcher, the gear, a folder click.
  //     Detached scope — see the header comment.
  effectScope(true).run(() => {
    const ui = useUiStore();
    const accounts = useAccountsStore();
    watch(
      () => ui.activeView,
      () => closeAll(),
    );
    watch(
      () => [accounts.selectedAccountId, accounts.scopeFolder],
      () => closeAll(),
    );
  });
}

export const vDismiss: Directive<HTMLDetailsElement> = {
  mounted(el) {
    install();
    tracked.add(el);
    el.addEventListener("toggle", onToggle);
  },
  unmounted(el) {
    tracked.delete(el);
    el.removeEventListener("toggle", onToggle);
    if (tracked.size === 0) topMost = null;
  },
};
