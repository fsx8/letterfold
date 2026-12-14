/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/**
 * WP 4.3: the push notification's copy + routing decision, as a pure
 * function so vitest can drive the rich/count-only/back-compat branches.
 * spa/public/push-sw.js mirrors this logic inline (a classic script — it
 * cannot import ES modules) with a KEEP-IN-SYNC comment; the mock
 * harness executes the REAL push-sw.js against synthesized payloads, so
 * the deployed file is what the branches assert.
 */

export interface PushPayload {
  unread?: unknown;
  ts?: unknown;
  test?: unknown;
  sender?: unknown;
  subject?: unknown;
  url?: unknown;
}

export interface PushDisplay {
  title: string;
  body: string;
  /** The Tier 2 deep link when the payload honestly carries one. */
  url: string | null;
  /** The unread count for the badge-on-click (null = unknown). */
  unread: number | null;
}

const str = (value: unknown): string =>
  typeof value === "string" ? value : "";

/**
 * Decide the notification's display from one push payload. Rich fields
 * (sender, subject) render only when honestly present — a rich payload
 * with a missing subject degrades that field, never crashes. Count-only
 * payloads render exactly today's copy.
 */
export function renderPushDisplay(payload: PushPayload): PushDisplay {
  const unread =
    typeof payload.unread === "number" && Number.isFinite(payload.unread)
      ? payload.unread
      : null;
  const sender = str(payload.sender);
  const subject = str(payload.subject);
  const url =
    typeof payload.url === "string" && payload.url.startsWith("/f/")
      ? payload.url
      : null;

  const title =
    unread !== null && unread > 0
      ? `Letterfold — ${unread} unread`
      : "Letterfold";
  let body: string;
  if (sender && subject) {
    // WP 4.3: the rich body — the opt-in lock-screen trade-off.
    body = `${sender} — ${subject}`;
  } else if (unread !== null && unread > 0) {
    body = payload.test
      ? `${unread} unread in the register — test notification`
      : "New mail arrived in the register";
  } else {
    body = payload.test
      ? "Test notification — the register is current"
      : "The register was updated";
  }
  return { title, body, url, unread };
}
