/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from "vitest";
import { selfRecipientKind } from "../src/composables/format";

/** WP 2.9: the "To me"/"Cc me" matcher — to/cc/none, case-insensitivity,
 *  display-name forms, and the same recipient-splitting shape the reply
 *  path uses. */

const self = new Set(["ada@example.de", "ada@wernerstudio.de"]);

describe("selfRecipientKind (WP 2.9)", () => {
  it("answers to / cc / none", () => {
    expect(selfRecipientKind("ada@example.de", "", self)).toBe("to");
    expect(
      selfRecipientKind(
        "Brigitte Pietsch <bp@example.de>",
        "Ada Example <ada@wernerstudio.de>",
        self,
      ),
    ).toBe("cc");
    expect(
      selfRecipientKind("bp@example.de", "cc@example.de", self),
    ).toBeNull();
    expect(selfRecipientKind("", "", self)).toBeNull();
  });

  it("is case-insensitive on the address", () => {
    expect(selfRecipientKind("ADA@Example.DE", "", self)).toBe("to");
    expect(
      selfRecipientKind("", "Ada Example <Ada@WernerStudio.de>", self),
    ).toBe("cc");
  });

  it("parses display-name forms and mixed separators", () => {
    expect(
      selfRecipientKind(
        '"Feldverein Vorstand" <ada@example.de>, other@example.de',
        "",
        self,
      ),
    ).toBe("to");
    expect(selfRecipientKind("a@example.de; ada@example.de", "", self)).toBe(
      "to",
    );
    // "to" wins over "cc" when both hit.
    expect(selfRecipientKind("ada@example.de", "ada@example.de", self)).toBe(
      "to",
    );
  });

  it("never matches a substring address", () => {
    expect(selfRecipientKind("notada@example.de", "", self)).toBeNull();
    expect(
      selfRecipientKind("ada@example.de.evil.example", "", self),
    ).toBeNull();
  });
});
