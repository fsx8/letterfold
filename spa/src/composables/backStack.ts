/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/**
 * Hardware Back button / browser history overlay stack.
 *
 * On Android PWAs, pressing the system Back button or edge-back gesture
 * while a transient overlay is open (drawer, selection mode, composer,
 * command palette, shortcuts help) would otherwise exit the PWA or leave
 * the current view. This controller pushes a lightweight same-URL sentinel
 * onto `window.history` per active overlay, preserves the underlying
 * `RouteState` so deep-links and reloads are untouched, and coordinates
 * cleanly with both hardware Back (`popstate`) and programmatic closes.
 */

export type OverlayKind =
  | "drawer"
  | "select"
  | "composer"
  | "palette"
  | "shortcuts";

export interface OverlayMarker {
  id: number;
  kind: OverlayKind;
}

export interface HistoryLike {
  readonly state: unknown;
  pushState(data: unknown, unused: string, url?: string | URL | null): void;
  replaceState(data: unknown, unused: string, url?: string | URL | null): void;
  back(): void;
}

const OVERLAY_KEY = "__lfOverlay";

export function readOverlayMarker(state: unknown): OverlayMarker | null {
  if (typeof state !== "object" || state === null) return null;
  const raw = (state as Record<string, unknown>)[OVERLAY_KEY];
  if (typeof raw !== "object" || raw === null) return null;
  const marker = raw as Partial<OverlayMarker>;
  if (
    typeof marker.id === "number" &&
    (marker.kind === "drawer" ||
      marker.kind === "select" ||
      marker.kind === "composer" ||
      marker.kind === "palette" ||
      marker.kind === "shortcuts")
  ) {
    return { id: marker.id, kind: marker.kind };
  }
  return null;
}

export function isOverlayHistoryState(state: unknown): boolean {
  return readOverlayMarker(state) !== null;
}

export function stripOverlayMarker(state: unknown): Record<string, unknown> {
  if (typeof state !== "object" || state === null) return {};
  const copy = { ...(state as Record<string, unknown>) };
  delete copy[OVERLAY_KEY];
  return copy;
}

export class OverlayBackStack {
  private stack: OverlayMarker[] = [];
  private nextId = 1;
  private ignoreNextPops = 0;

  constructor(
    private readonly getHistory: () => HistoryLike | null,
    private readonly getUrl: () => string,
  ) {}

  activeKinds(): OverlayKind[] {
    return this.stack.map((entry) => entry.kind);
  }

  has(kind: OverlayKind): boolean {
    return this.stack.some((entry) => entry.kind === kind);
  }

  /** Push a same-URL sentinel entry for an opened overlay (no-op if active). */
  push(kind: OverlayKind): number | null {
    if (this.has(kind)) return null;
    const history = this.getHistory();
    if (!history) return null;
    const id = this.nextId++;
    const marker: OverlayMarker = { id, kind };
    this.stack.push(marker);
    const base = stripOverlayMarker(history.state);
    try {
      history.pushState({ ...base, [OVERLAY_KEY]: marker }, "", this.getUrl());
    } catch {
      this.stack.pop();
      return null;
    }
    return id;
  }

  /** Programmatic close (X button, scrim, Done, Escape): unwind the sentinel
   *  only if it is still the top history entry so no stray entry lingers. */
  dismiss(kind: OverlayKind): void {
    const idx = this.stack.findIndex((entry) => entry.kind === kind);
    if (idx === -1) return;
    const [removed] = this.stack.splice(idx, 1);
    const history = this.getHistory();
    if (!history || !removed) return;
    const top = readOverlayMarker(history.state);
    if (top && top.id === removed.id) {
      this.ignoreNextPops += 1;
      try {
        history.back();
      } catch {
        this.ignoreNextPops = Math.max(0, this.ignoreNextPops - 1);
      }
    }
  }

  /** Called before a real route push (e.g. picking a folder inside the open
   *  drawer): consumes the active sentinel so the caller replaces it with the
   *  new URL instead of leaving an orphan overlay entry in history. */
  consumeTopForNavigation(): boolean {
    const history = this.getHistory();
    if (!history) return false;
    const top = readOverlayMarker(history.state);
    if (!top) return false;
    const idx = this.stack.findIndex((entry) => entry.id === top.id);
    if (idx !== -1) this.stack.splice(idx, 1);
    return true;
  }

  /** Inspect a `popstate` event before route restoration runs.
   *  Returns `{ handled: true }` when either a programmatic dismiss unwound
   *  its own sentinel or hardware Back closed the topmost overlay. */
  handlePopstate(currentState: unknown): {
    handled: boolean;
    closed?: OverlayKind;
  } {
    if (this.ignoreNextPops > 0) {
      this.ignoreNextPops -= 1;
      return { handled: true };
    }
    if (this.stack.length === 0) return { handled: false };
    const top = this.stack[this.stack.length - 1]!;
    const marker = readOverlayMarker(currentState);
    if (marker && marker.id === top.id) {
      return { handled: false };
    }
    this.stack.pop();
    return { handled: true, closed: top.kind };
  }

  reset(): void {
    this.stack = [];
    this.ignoreNextPops = 0;
  }
}
