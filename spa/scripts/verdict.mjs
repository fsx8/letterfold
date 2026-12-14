/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/**
 * The shared verdict contract for the regression harnesses (review fix:
 * four mock harnesses used to print JSON and exit 0 unconditionally, and
 * the two verdict filters that existed missed string/undefined failure
 * markers).
 *
 * THE CONTRACT (applied everywhere, one definition):
 *   - A step PASSES when its value is `true` or the existing "captured"
 *     screenshot marker. Every harness writes its steps accordingly: an
 *     observation whose GOOD outcome is "absent" is stored inverted
 *     (noGhostPicker = every picker closed), never as a raw false.
 *   - Everything else FAILS: false, 0, null, undefined (a step that never
 *     ran is a failure, not a pass), and any other string (honest failure
 *     markers like "no feldverein row rendered").
 *   - Objects recurse into their leaves (dot-path keys).
 *   - Keys listed as INFO are diagnostic-only — counts, captured text,
 *     URLs, debug dumps — and never gate the exit code.
 *   - Any entry in result.errors (page errors, console errors) fails too,
 *     minus the benign Chromium layout-loop noise (isBenignPageError).
 */

/**
 * The one pass rule. Exported so a harness can reuse it for ad-hoc checks.
 */
export function isPass(value) {
  return value === true || value === "captured";
}

/**
 * Collect failing steps. `info` lists dot-paths (exact) that never gate.
 * Returns the failing dot-path keys with a short rendering of the value.
 */
export function collectFailures(steps, info = [], prefix = "") {
  const failures = [];
  for (const [key, value] of Object.entries(steps ?? {})) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (info.includes(path)) continue;
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      failures.push(...collectFailures(value, info, path));
      continue;
    }
    if (!isPass(value)) {
      failures.push(`${path}=${JSON.stringify(value)?.slice(0, 60)}`);
    }
  }
  return failures;
}

/**
 * The benign Chromium page-error noise: a layout-loop artifact of legit
 * reflows (virtualized register + arrival banner mount). Filtered at the
 * pageerror handlers so it can never flip a verdict; everything else is
 * collected.
 */
export function isBenignPageError(text) {
  // Chromium layout-loop noise (the classic benign one), plus the console
  // "Failed to load resource" line Chromium logs for any failed/aborted
  // subresource — the real harnesses' patient flows deliberately abort
  // in-flight saves (the 90 s window), and each abort logs exactly this.
  // Real JS exceptions still arrive as pageerror events and gate.
  return (
    /ResizeObserver loop/i.test(text ?? "") ||
    /Failed to load resource/i.test(text ?? "")
  );
}

/**
 * The strict verdict: print the result JSON, collect failures + errors,
 * exit 1 on any. Used by every MOCK harness (CI gates on these).
 */
export function finish(name, result, { info = [] } = {}) {
  console.log(JSON.stringify(result, null, 1));
  const errors = (result.errors ?? []).filter((e) => !isBenignPageError(e));
  const failures = collectFailures(result.steps ?? result.checks ?? {}, info);
  if (failures.length > 0 || errors.length > 0) {
    console.error(
      `FAIL — failing steps: ${failures.join(", ") || "none"}; errors: ${errors.length}` +
        (errors.length > 0 ? ` (${errors[0]})` : ""),
    );
    process.exitCode = 1;
  } else {
    console.log(`${name}: ALL GREEN`);
  }
}

/**
 * The REAL-mode verdict (honest but conservative — real mailboxes vary, so
 * only the listed CRITICAL steps must pass, plus the error budget):
 * exit 1 when errors are non-empty or a critical step is not true. Used by
 * the real harnesses; the critical list is declared per harness.
 */
export function finishCritical(name, result, { critical = [] } = {}) {
  console.log(JSON.stringify(result, null, 1));
  const errors = (result.errors ?? []).filter((e) => !isBenignPageError(e));
  // real-check keeps its observations at the result's top level; the mock
  // harnesses nest them under steps/checks — accept all three shapes.
  const steps = result.steps ?? result.checks ?? result;
  // Critical keys may use dotted paths into nested groups (settings-check
  // hangs its groups off the result itself: opsStatus.healthVersion …).
  // BUT some keys simply CONTAIN dots ("2.12.bannerAbsent") — try the
  // exact key first, then fall back to walking the path (review fix
  // 2026-11-27: the split-first form made every dotted numeric key fail
  // unconditionally, so real-check could never come out green).
  const resolve = (key) => {
    const direct = (steps ?? {})[key];
    if (direct !== undefined) return direct;
    return key
      .split(".")
      .reduce((node, part) => (node == null ? node : node[part]), steps);
  };
  const failedCritical = critical.filter((key) => resolve(key) !== true);
  if (failedCritical.length > 0 || errors.length > 0) {
    console.error(
      `FAIL — critical steps: ${failedCritical.join(", ") || "none"}; errors: ${errors.length}` +
        (errors.length > 0 ? ` (${errors[0]})` : ""),
    );
    process.exitCode = 1;
  } else {
    console.log(`${name}: GREEN (critical set)`);
  }
}
