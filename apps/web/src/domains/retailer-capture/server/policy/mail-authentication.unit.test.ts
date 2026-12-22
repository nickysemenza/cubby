import { describe, expect, it } from "vite-plus/test";

import { senderAuthentication } from "./mail-authentication";

const STORE = "orders@mail.store.example";
const saw = (value?: string, from = `Synthetic store <${STORE}>`) =>
  senderAuthentication(
    value === undefined ? { from } : { from, "authentication-results": value },
    STORE,
  );
const POLICY = "dmarc=pass header.from=store.example";
const PASS = `mx.google.com; ${POLICY}`;

describe("what the mail provider saw of a sender", () => {
  it("accepts a passed policy", () => {
    expect(
      saw(
        "mx.google.com; dkim=pass header.i=@relay.example; spf=fail smtp.mailfrom=a@b.example; dmarc=pass (p=REJECT sp=REJECT) header.from=store.example",
      ),
    ).toBe("pass");
  });

  it("ignores another server's result below the provider's", () => {
    expect(
      saw(
        `${PASS}, spf=pass (sender IP is 192.0.2.1) smtp.mailfrom=relay.example;dmarc=pass action=none header.from=store.example`,
      ),
    ).toBe("pass");
  });

  it.each([
    ", ",
    ", [x]; ",
    ", (c) x.example; ",
    ', "x.example"; ',
    ", x/y; ",
    ",\n",
  ])("refuses a pass the sender wrote after %j", (gap) => {
    expect(
      saw(
        `mx.google.com; spf=pass smtp.mailfrom=a@forged.example${gap}${POLICY}`,
      ),
    ).toBe("fail");
  });

  it("takes a policy on the address's own domain, and for no other", () => {
    expect(saw(PASS.replace("store", "mail.store"))).toBe("pass");
    expect(saw(PASS.replace("store", "other.store"))).toBe("fail");
    expect(saw(PASS.replace("store", "forged"))).toBe("fail");
    expect(saw("mx.google.com; dmarc=pass")).toBe("fail");
  });

  it.each([
    `"Synthetic store <${STORE}>" <billing@forged.example>`,
    `billing@forged.example (Store <${STORE}>)`,
    `<${STORE}>, <billing@forged.example>`,
    "",
  ])("refuses a pass on a mail from %s", (from) => {
    expect(saw(PASS, from)).toBe("fail");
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
    [
      "a pass written inside a bare address",
      `mx.google.com; spf=pass smtp.mailfrom=a;${POLICY} @x; dmarc=fail`,
    ],
    [
      "a quote that closes in another server's result",
      `mx.google.com; spf=none "; dmarc=fail header.from=store.example, relay.example; x=";${POLICY}`,
    ],
    ["an unbalanced bracket", `${PASS} )`],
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
