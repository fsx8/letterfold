import { describe, expect, it } from "vitest";
import {
  folderToken as sidecarFolderToken,
  messageDeepLink,
} from "../../sidecar/src/folder-token.js";
import {
  folderToken as spaFolderToken,
  messageUrl,
} from "../src/composables/links";

/**
 * WP 4.3: THE deep-link token sync — the sidecar builds push-notification
 * URLs (/f/<token>/<id>) and the SPA's folder-token map resolves them.
 * The two FNV-1a codecs are independent ports; computed-value equality is
 * the enforcement (a stale token degrades to All mail, so drift here
 * would silently break every deep link — see links.ts WP 2.1 contract).
 */
describe("deep-link token sync (sidecar ↔ spa, computed values)", () => {
  const paths = [
    "imap://ada%40wernerstudio.de@mail.example/INBOX",
    "imap://vorstand@feldverein.example/Sent",
    "imap://ada%40wernerstudio.de@mail.example/Archive/2024",
    "mailbox://nobody@Local%20Folders/Trash",
    "",
  ];

  it("both codecs produce identical tokens", () => {
    for (const path of paths) {
      expect(sidecarFolderToken(path)).toBe(spaFolderToken(path));
    }
  });

  it("tokens match the documented shape (8 base36 chars, deterministic)", () => {
    const token = spaFolderToken(paths[0]!);
    expect(token).toMatch(/^[0-9a-z]{8}$/);
    expect(spaFolderToken(paths[0]!)).toBe(token);
  });

  it("sidecar deep links equal the SPA's message URLs", () => {
    for (const path of paths.slice(0, 3)) {
      expect(messageDeepLink(path, "msg-42")).toBe(
        messageUrl(spaFolderToken(path), "msg-42"),
      );
    }
  });
});
