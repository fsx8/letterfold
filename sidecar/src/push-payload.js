/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/**
 * WP 4.3: push payload shaping, pure and dependency-free so vitest can
 * drive it. Privacy posture: the DEFAULT payload is the count-only pair
 * of today; sender/subject enrichment is opt-in per subscription
 * (`rich: true`, stored at subscribe time by push.js addSubscription —
 * re-subscribing refreshes it). The delta search that FEEDS the
 * enrichment runs only when at least one stored subscription asked.
 */

/**
 * The cheap delta read: messages arrived since the previous poll, minimal
 * fields. ONE searchMessages call per count change, only when a rich
 * subscription exists. Not hour-floored on purpose — this is a live
 * delta probe that bypasses the cache (the hour-floor invariant governs
 * recentQueryArgs' cache keys, not this).
 * @param {number} sinceMs epoch ms of the previous poll observation
 * @returns {Record<string, unknown>}
 */
export function deltaSearchArgs(sinceMs) {
  const since = Number.isFinite(sinceMs) && sinceMs > 0 ? sinceMs : Date.now() - 60_000;
  return {
    query: '',
    startDate: new Date(since).toISOString(),
    maxResults: 3,
    fields: ['author', 'subject', 'date'],
  };
}

const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

/**
 * Validate a quiet-hours window (`{ start: "HH:MM", end: "HH:MM", timeZone?: string }`).
 * Returns a normalized object or undefined when invalid / equal start & end.
 * @param {any} qh
 * @returns {{start: string, end: string, timeZone?: string} | undefined}
 */
export function normalizeQuietHours(qh) {
  if (!qh || typeof qh !== 'object') return undefined;
  const start = typeof qh.start === 'string' ? qh.start.trim() : '';
  const end = typeof qh.end === 'string' ? qh.end.trim() : '';
  if (!HHMM_RE.test(start) || !HHMM_RE.test(end) || start === end) return undefined;
  /** @type {{start: string, end: string, timeZone?: string}} */
  const out = { start, end };
  if (typeof qh.timeZone === 'string' && qh.timeZone.trim()) {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: qh.timeZone.trim() }).format(0);
      out.timeZone = qh.timeZone.trim();
    } catch {
      /* invalid IANA zone — fall back to UTC */
    }
  }
  return out;
}

/**
 * Whether `now` falls inside `quietHours` (supports overnight ranges like 22:00–07:00
 * and daytime ranges like 13:00–15:00). Pure and dependency-free.
 * @param {{start: string, end: string, timeZone?: string} | undefined} quietHours
 * @param {Date} [now]
 * @returns {boolean}
 */
export function isInQuietHours(quietHours, now = new Date()) {
  if (!quietHours) return false;
  const toMin = (hhmm) => {
    const [h, m] = hhmm.split(':').map(Number);
    return h * 60 + m;
  };
  const startMin = toMin(quietHours.start);
  const endMin = toMin(quietHours.end);
  if (startMin === endMin) return false;
  let curMin;
  if (quietHours.timeZone) {
    try {
      const parts = new Intl.DateTimeFormat('en-GB', {
        timeZone: quietHours.timeZone,
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      }).formatToParts(now);
      const h = Number(parts.find((p) => p.type === 'hour')?.value ?? 0);
      const m = Number(parts.find((p) => p.type === 'minute')?.value ?? 0);
      curMin = h * 60 + m;
    } catch {
      curMin = now.getUTCHours() * 60 + now.getUTCMinutes();
    }
  } else {
    curMin = now.getUTCHours() * 60 + now.getUTCMinutes();
  }
  return startMin < endMin
    ? curMin >= startMin && curMin < endMin
    : curMin >= startMin || curMin < endMin;
}

/**
 * The subscription record for the store: preserve `rich`, `quietHours`, and
 * `accountIds`, drop everything else unknown.
 * @param {any} body a validated PushSubscription JSON (+ optional prefs)
 * @param {string} addedAt ISO timestamp
 * @returns {{endpoint: string, keys: {p256dh: string, auth: string}, addedAt: string, rich?: boolean, quietHours?: {start: string, end: string, timeZone?: string}, accountIds?: string[]}}
 */
export function subscriptionRecord(body, addedAt) {
  /** @type {{endpoint: string, keys: {p256dh: string, auth: string}, addedAt: string, rich?: boolean, quietHours?: {start: string, end: string, timeZone?: string}, accountIds?: string[]}} */
  const record = {
    endpoint: body.endpoint,
    keys: { p256dh: body.keys.p256dh, auth: body.keys.auth },
    addedAt,
  };
  if (body.rich === true) record.rich = true;
  const qh = normalizeQuietHours(body.quietHours);
  if (qh) record.quietHours = qh;
  if (Array.isArray(body.accountIds)) {
    const clean = [
      ...new Set(
        body.accountIds
          .filter((id) => typeof id === 'string')
          .map((id) => id.trim())
          .filter(Boolean),
      ),
    ];
    if (clean.length > 0) record.accountIds = clean;
  }
  return record;
}

/**
 * Whether a stored subscription should receive this push notification.
 * Test notifications always deliver (bypass quiet hours & account filters).
 * @param {{quietHours?: {start: string, end: string, timeZone?: string}, accountIds?: string[]}} sub
 * @param {{test?: boolean, changedAccountIds?: string[], now?: Date}} [opts]
 * @returns {boolean}
 */
export function shouldDeliverPush(sub, opts = {}) {
  if (opts.test) return true;
  if (isInQuietHours(sub?.quietHours, opts.now)) return false;
  if (
    Array.isArray(sub?.accountIds) &&
    sub.accountIds.length > 0 &&
    Array.isArray(opts.changedAccountIds) &&
    opts.changedAccountIds.length > 0
  ) {
    const allowed = new Set(sub.accountIds);
    if (!opts.changedAccountIds.some((id) => allowed.has(id))) return false;
  }
  return true;
}

/**
 * Whether ANY stored subscription filters by accountIds — used alongside
 * anyRichSubscriptions so the poll knows to run the cheap delta read.
 * @param {Array<{accountIds?: string[]}>} list
 * @returns {boolean}
 */
export function anyAccountFilteredSubscriptions(list) {
  return (
    Array.isArray(list) &&
    list.some((sub) => Array.isArray(sub?.accountIds) && sub.accountIds.length > 0)
  );
}

/**
 * Whether ANY stored subscription asked for rich payloads — the gate for
 * the delta search (never run when nobody asked).
 * @param {Array<{rich?: boolean}>} list
 * @returns {boolean}
 */
export function anyRichSubscriptions(list) {
  return Array.isArray(list) && list.some((sub) => sub?.rich === true);
}

/**
 * The enriched payload for rich subscriptions: the count-only base plus
 * sender/subject/messageRef/deep-link from the delta row's FIRST match.
 * Missing fields never crash — each is added only when honestly present,
 * so the SW renderer can fall back to today's copy per field. The
 * deep-link builder is injected by the caller (sidecar/src/folder-token.js
 * messageDeepLink) so this module stays dependency-free; a builder throw
 * is caught — the payload just loses its url.
 * @param {{unread: number | null, ts: string, test?: boolean}} base
 * @param {Record<string, unknown> | undefined} row the delta search's row
 * @param {(folderPath: string, id: string) => string} deepLinkBuilder
 * @returns {typeof base & {sender?: string, subject?: string, messageRef?: {id: string, folderPath: string}, url?: string}}
 */
export function buildEnrichedPayload(base, row, deepLinkBuilder) {
  const payload = { ...base };
  if (!row || typeof row !== 'object') return payload;
  if (typeof row.author === 'string' && row.author) payload.sender = row.author;
  if (typeof row.subject === 'string' && row.subject) payload.subject = row.subject;
  if (
    typeof row.id === 'string' &&
    row.id &&
    typeof row.folderPath === 'string' &&
    row.folderPath
  ) {
    payload.messageRef = { id: row.id, folderPath: row.folderPath };
    try {
      payload.url = deepLinkBuilder(row.folderPath, row.id);
    } catch {
      /* a token failure must never take the payload down — no url then */
    }
  }
  return payload;
}
