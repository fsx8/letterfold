/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/**
 * The remote-image sender-domain whitelist (owner decision, feedback
 * item 7, 2026-11-26): alongside the per-message "Load images" consent,
 * the reader offers "Always allow from <sender's domain>". The entries
 * live in the settings store (`remoteImageDomains`, lowercased, without
 * the @). Pure functions, exported for the sanitizer-gate tests.
 *
 * Matching semantics are deliberately narrow: EXACT domain equality
 * (case-insensitive). A whitelisted `github.com` never covers
 * `mail.github.com` — a subdomain is a different sender until the owner
 * whitelists it too. No wildcards, ever.
 */

/** Extract the lowercased sending domain from a From/author wire value
 *  ("Full Name <a@b.example>", "a@b.example"), or null when none parses. */
export function senderDomainOf(author: string): string | null {
  if (!author) return null;
  const angle = author.match(/<([^>]+)>/);
  const address = (angle ? angle[1]! : author).trim();
  const at = address.lastIndexOf("@");
  if (at <= 0 || at === address.length - 1) return null;
  const domain = address
    .slice(at + 1)
    .trim()
    .toLowerCase();
  if (!domain || domain.includes("@") || domain.includes(" ")) return null;
  return domain;
}

/** Normalize a whitelist entry as the user might type it ("@GitHub.com")
 *  into the stored form (lowercased, no @, no spaces). Null when unusable. */
export function normalizeWhitelistDomain(raw: string): string | null {
  const domain = raw.trim().toLowerCase().replace(/^@+/, "");
  if (
    !domain ||
    /\s/.test(domain) ||
    !domain.includes(".") ||
    domain.startsWith("@")
  )
    return null;
  return domain;
}

/**
 * The gate: is this sender's domain whitelisted? Exact, case-insensitive
 * equality only — a parent entry does NOT cover its subdomains.
 */
export function isSenderWhitelisted(
  domains: readonly string[],
  author: string,
): boolean {
  const domain = senderDomainOf(author);
  if (!domain) return false;
  return domains.some((entry) => entry.toLowerCase() === domain);
}
