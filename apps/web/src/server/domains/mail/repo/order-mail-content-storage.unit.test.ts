import { describe, expect, it } from "vitest";

import {
  compactOrderMailHeaders,
  createMemoryOrderMailContentStorage,
  decodeOrderMailContent,
  encodeOrderMailContent,
  getOrderMailContent,
  hasRetainedMailBody,
  hasRetainedMailText,
  orderMailContentKey,
  putOrderMailContent,
} from "./order-mail-content-storage";
import { resolveOrderMailContent } from "./retained-mail";

describe("order-mail-content-storage", () => {
  it("round-trips gzipped RetainedMailContent through R2 storage and supports uncompressed JSON", async () => {
    const storage = createMemoryOrderMailContentStorage();
    const key = orderMailContentKey(
      "00000000-0000-4000-8000-000000000001",
      "attempt-1",
    );
    const sample = {
      snippet: "Synthetic snippet",
      bodyText: "Synthetic order #SYN-100",
      bodyHtml: "<p>Synthetic order <strong>#SYN-100</strong></p>",
      headers: {
        from: "orders@vendor.example",
        to: "member@household.example",
        "dkim-signature": "v=1; a=rsa-sha256; d=vendor.example; b=synthetic",
      },
    };

    const encoded = await encodeOrderMailContent(sample);
    expect(encoded[0]).toBe(0x1f);
    expect(encoded[1]).toBe(0x8b);
    expect(await decodeOrderMailContent(encoded)).toEqual(sample);

    await putOrderMailContent(storage, key, sample);
    expect(await getOrderMailContent(storage, key)).toEqual(sample);

    const plainBytes = new TextEncoder().encode(JSON.stringify(sample));
    expect(await decodeOrderMailContent(plainBytes)).toEqual(sample);
  });

  it("compacts headers to addressing, forwarding, identity, and Cubby inbound keys", () => {
    expect(
      compactOrderMailHeaders({
        from: "orders@vendor.example",
        to: "member@household.example",
        cc: "partner@household.example",
        subject: "Synthetic receipt",
        "x-forwarded-for": "other@example.test",
        "x-cubby-inbound-tag": "purchase",
        "dkim-signature": "huge-transport-header",
        received: "from mx.example.test",
      }),
    ).toEqual({
      from: "orders@vendor.example",
      to: "member@household.example",
      cc: "partner@household.example",
      subject: "Synthetic receipt",
      "x-forwarded-for": "other@example.test",
      "x-cubby-inbound-tag": "purchase",
    });
    expect(
      compactOrderMailHeaders({ "dkim-signature": "only-noise" }),
    ).toBeNull();
  });

  it("computes text/body retention flags and resolves R2 > PG fallback > disposed shell", async () => {
    expect(
      hasRetainedMailText({ snippet: "hi", bodyText: null, bodyHtml: null }),
    ).toBe(true);
    expect(
      hasRetainedMailBody({ snippet: "hi", bodyText: null, bodyHtml: null }),
    ).toBe(false);
    expect(
      hasRetainedMailBody({ snippet: null, bodyText: "body", bodyHtml: null }),
    ).toBe(true);

    const storage = createMemoryOrderMailContentStorage();
    const key = orderMailContentKey(
      "00000000-0000-4000-8000-000000000002",
      "attempt-1",
    );
    await putOrderMailContent(storage, key, {
      snippet: "r2",
      bodyText: "r2-body",
      bodyHtml: null,
    });

    // R2 wins over legacy inline PG content when contentObjectKey is present.
    expect(
      await resolveOrderMailContent(
        {
          contentObjectKey: key,
          content: { snippet: "pg", bodyText: "pg-body", bodyHtml: null },
          headers: { from: "a@b.example" },
        },
        storage,
      ),
    ).toEqual({ snippet: "r2", bodyText: "r2-body", bodyHtml: null });

    // Pre-backfill rows without contentObjectKey fall back to inline PG content.
    expect(
      await resolveOrderMailContent(
        {
          contentObjectKey: null,
          content: { snippet: "pg", bodyText: "pg-body", bodyHtml: null },
          headers: null,
        },
        storage,
      ),
    ).toEqual({ snippet: "pg", bodyText: "pg-body", bodyHtml: null });

    // Disposed rows return an empty body shell with inline attribution headers.
    expect(
      await resolveOrderMailContent(
        {
          contentObjectKey: null,
          content: null,
          headers: { from: "orders@vendor.example" },
        },
        storage,
      ),
    ).toEqual({
      snippet: null,
      bodyText: null,
      bodyHtml: null,
      headers: { from: "orders@vendor.example" },
    });
  });
});
