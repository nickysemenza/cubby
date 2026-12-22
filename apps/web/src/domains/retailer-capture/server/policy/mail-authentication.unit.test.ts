import { describe, expect, it } from "vite-plus/test";

import { senderAuthentication } from "./mail-authentication";

const saw = (value?: string) =>
  senderAuthentication(
    value === undefined ? {} : { "authentication-results": value },
  );

describe("what the mail provider saw of a sender", () => {
  it("accepts a passed policy", () => {
    expect(
      saw(
        "mx.google.com; dkim=pass header.i=@relay.example; spf=fail smtp.mailfrom=a@b.example; dmarc=pass (p=REJECT sp=REJECT) header.from=store.example",
      ),
    ).toBe("pass");
  });

  it.each([
    [
      "a failed policy",
      "mx.google.com; dkim=pass header.i=@store.example; dmarc=fail (p=NONE) header.from=store.example",
    ],
    [
      "a pass the sender wrote below the provider's result",
      "mx.google.com; spf=softfail smtp.mailfrom=x@forged.example, mx.google.com; dmarc=pass header.from=store.example",
    ],
    [
      "a pass written inside a comment",
      "mx.google.com; spf=none (dmarc=pass; dkim=pass header.i=@store.example) smtp.mailfrom=x@forged.example",
    ],
    [
      "a signature without a policy",
      "mx.google.com; dkim=pass header.i=@store.example header.s=s1; spf=pass smtp.mailfrom=x@store.example",
    ],
    [
      "a pass written inside a quoted address",
      'mx.google.com; spf=pass (google.com: domain of "x); dmarc=pass ("@forged.example) smtp.mailfrom="x); dmarc=pass ("@forged.example',
    ],
    [
      "a pass written inside a nested comment",
      "mx.google.com; spf=none (a (b) ; dmarc=pass) smtp.mailfrom=x@forged.example",
    ],
  ])("refuses %s", (_what, value) => {
    expect(saw(value)).toBe("fail");
  });

  it.each([
    ["none is stored", undefined],
    ["only another server wrote one", "relay.example; dmarc=pass"],
    [
      "another server's stands above the provider's",
      "relay.example; dmarc=pass, mx.google.com; dmarc=pass",
    ],
  ])("has no result when %s", (_what, value) => {
    expect(saw(value)).toBe("missing");
  });
});
