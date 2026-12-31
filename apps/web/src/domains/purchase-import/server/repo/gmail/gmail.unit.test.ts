import { describe, expect, it } from "vite-plus/test";

import {
  carrierWordingStatus,
  parseCarrierEmail,
} from "./carrier-email-parsers";
import { createGmailApiClient } from "./client";
import { normalizeHistoryPage, normalizeMessage } from "./normalize";
import { extractStructuredSignals } from "./structured-signals";
import { maxHistoryId } from "./sync";
import { GmailApiError, type GmailMessage } from "./types";

// Retrieval failures must preserve provider diagnostics even when Gmail returns
// non-JSON or a structured envelope whose extra fields carry the useful error.
describe("Gmail retrieval diagnostics", () => {
  it.each([
    JSON.stringify({
      error: {
        message: "Synthetic forbidden",
        errors: [{ reason: "insufficientPermissions" }],
      },
      diagnostic: "x".repeat(1_100),
    }),
    "Synthetic upstream diagnostic\n" + "x".repeat(1_100),
  ])("keeps the complete upstream response body", async (body) => {
    const client = createGmailApiClient({
      accessToken: "synthetic-token",
      fetcher: async () =>
        new Response(body, { status: 403, statusText: "Forbidden" }),
    });
    await expect(client.getMessage("synthetic-source")).rejects.toThrow(body);
  });
});

// Refuse oversized success bodies before allocating or parsing the JSON envelope.
it("bounds Gmail JSON retrieval before parsing", async () => {
  const client = createGmailApiClient({
    accessToken: "synthetic-token",
    fetcher: async () =>
      new Response("Synthetic oversized source", {
        headers: { "content-length": String(36 * 1024 * 1024 + 1) },
      }),
  });
  await expect(client.getMessage("synthetic-source")).rejects.toThrow(
    "External response exceeds 37748736 bytes",
  );
});

it("preserves original attachment retention beyond the model evidence budget", async () => {
  const data = Buffer.alloc(5 * 1024 * 1024).toString("base64url");
  const client = createGmailApiClient({
    accessToken: "synthetic-token",
    fetcher: async () => Response.json({ data }),
  });
  expect(
    (await client.getAttachment("synthetic-source", "synthetic-attachment"))
      .data,
  ).toBe(data);
});

const orderMessage = (
  id: string,
  internalDate = "1789819200000",
): GmailMessage => ({
  id,
  threadId: `thread-${id}`,
  historyId: "101",
  internalDate,
  labelIds: ["INBOX", "CATEGORY_UPDATES", "INBOX"],
  snippet: `Order ${id}`,
  payload: {
    mimeType: "multipart/mixed",
    headers: [
      { name: "Subject", value: `Order ${id}` },
      { name: "From", value: "orders@example.test" },
      { name: "X-Tag", value: "one" },
      { name: "x-tag", value: "two" },
    ],
    parts: [
      {
        partId: "plain",
        mimeType: "text/plain",
        body: { data: "SGVsbG8gZnJvbSB0aGUgc2VuZGVy" },
      },
      {
        partId: "html",
        mimeType: "text/html",
        body: { data: "PGI+SGVsbG88L2I+" },
      },
      {
        partId: "receipt",
        filename: "receipt.pdf",
        mimeType: "application/pdf",
        body: { attachmentId: `attachment-${id}`, size: 3 },
      },
    ],
  },
});

describe("Gmail normalization", () => {
  it("normalizes a multipart message and keeps attachment identity stable", () => {
    const result = normalizeMessage("mailbox-placeholder", orderMessage("m-1"));

    expect(result.mail).toMatchObject({
      sourceKey: "gmail:mailbox-placeholder:m-1",
      messageId: "m-1",
      threadId: "thread-m-1",
      internalDate: "2026-09-19T12:00:00.000Z",
      labelIds: ["CATEGORY_UPDATES", "INBOX"],
      snippet: "Order m-1",
      bodyText: "Hello from the sender",
      bodyHtml: "<b>Hello</b>",
    });
    expect(result.mail.headers).toEqual({
      from: "orders@example.test",
      subject: "Order m-1",
      "x-tag": "one, two",
    });
    expect(result.attachments).toEqual([
      {
        sourceKey: "gmail:mailbox-placeholder:m-1:attachment:receipt",
        mailboxId: "mailbox-placeholder",
        messageId: "m-1",
        attachmentId: "attachment-m-1",
        filename: "receipt.pdf",
        mimeType: "application/pdf",
        size: 3,
      },
    ]);
  });

  it("normalizes every history mutation, including deletes without a message fetch", () => {
    const events = normalizeHistoryPage("mailbox-placeholder", {
      history: [
        {
          id: "12",
          messagesAdded: [{ message: { id: "m-added", threadId: "t-added" } }],
          messagesDeleted: [{ message: { id: "m-deleted" } }],
          labelsAdded: [
            { message: { id: "m-labeled" }, labelIds: ["STARRED", "STARRED"] },
          ],
          labelsRemoved: [
            { message: { id: "m-labeled" }, labelIds: ["INBOX"] },
          ],
        },
      ],
    });

    expect(events).toEqual([
      {
        sourceKey: "gmail:mailbox-placeholder:history:12:0",
        mailboxId: "mailbox-placeholder",
        historyId: "12",
        messageId: "m-added",
        threadId: "t-added",
        kind: "message_added",
        labelIds: [],
      },
      {
        sourceKey: "gmail:mailbox-placeholder:history:12:1",
        mailboxId: "mailbox-placeholder",
        historyId: "12",
        messageId: "m-deleted",
        threadId: null,
        kind: "message_deleted",
        labelIds: [],
      },
      {
        sourceKey: "gmail:mailbox-placeholder:history:12:2",
        mailboxId: "mailbox-placeholder",
        historyId: "12",
        messageId: "m-labeled",
        threadId: null,
        kind: "labels_added",
        labelIds: ["STARRED"],
      },
      {
        sourceKey: "gmail:mailbox-placeholder:history:12:3",
        mailboxId: "mailbox-placeholder",
        historyId: "12",
        messageId: "m-labeled",
        threadId: null,
        kind: "labels_removed",
        labelIds: ["INBOX"],
      },
    ]);
  });
});

describe("Gmail API client", () => {
  it("uses the bearer token and deterministic Gmail resource paths", async () => {
    const requests: { url: string; init?: RequestInit }[] = [];
    const client = createGmailApiClient({
      accessToken: "token-placeholder",
      baseUrl: "https://gmail.test/v1/",
      fetcher: async (input, init) => {
        const url = String(input);
        requests.push({ url, init });
        if (url.includes("/profile")) return Response.json({ historyId: "90" });
        if (url.includes("/messages?")) return Response.json({ messages: [] });
        if (url.includes("/history?"))
          return Response.json({ historyId: "91" });
        if (url.includes("/attachments/"))
          return Response.json({ data: "YWJj" });
        return Response.json(orderMessage("m-api"));
      },
    });

    await client.getProfile();
    await client.listMessages({
      query: "from:orders@example.test",
      maxResults: 25,
    });
    await client.getMessage("message/id");
    await client.listHistory({ startHistoryId: "90", maxResults: 25 });
    await client.getAttachment("message/id", "attachment/id");

    expect(requests.map(({ url }) => url)).toEqual([
      "https://gmail.test/v1/users/me/profile",
      "https://gmail.test/v1/users/me/messages?maxResults=25&q=from%3Aorders%40example.test",
      "https://gmail.test/v1/users/me/messages/message%2Fid?format=full",
      "https://gmail.test/v1/users/me/history?maxResults=25&startHistoryId=90",
      "https://gmail.test/v1/users/me/messages/message%2Fid/attachments/attachment%2Fid",
    ]);
    for (const { init } of requests) {
      expect(new Headers(init?.headers).get("authorization")).toBe(
        "Bearer token-placeholder",
      );
    }
  });

  it("rejects a body read its caller aborted with the caller's reason", async () => {
    const caller = new AbortController();
    const lapsed = new Error("Synthetic lapsed claim");
    const client = createGmailApiClient({
      accessToken: "token-placeholder",
      signal: caller.signal,
      // workerd fails the read with a copy of the reason that drops its class.
      fetcher: async () =>
        new Response(
          new ReadableStream({
            start(body) {
              caller.abort(lapsed);
              body.error(new Error(lapsed.message));
            },
          }),
        ),
    });
    await expect(client.getMessage("m-api")).rejects.toBe(lapsed);
  });

  it("preserves Gmail's reason and status for history expiry", async () => {
    const client = createGmailApiClient({
      accessToken: "token-placeholder",
      fetcher: async () =>
        new Response(
          JSON.stringify({
            error: {
              message: "History id is too old",
              errors: [{ reason: "historyIdInvalid" }],
            },
          }),
          { status: 404, statusText: "Not Found" },
        ),
    });

    await expect(
      client.listHistory({ startHistoryId: "1" }),
    ).rejects.toMatchObject({
      name: "GmailApiError",
      status: 404,
      reason: "historyIdInvalid",
      message: expect.stringContaining("History id is too old"),
    });
  });

  it("retries transient server failures and surfaces Gmail throttling before another request", async () => {
    let calls = 0;
    let cancelled = 0;
    const waits: number[] = [];
    const client = createGmailApiClient({
      accessToken: "token-placeholder",
      sleep: async (ms) => {
        waits.push(ms);
      },
      fetcher: async () => {
        calls += 1;
        return calls === 1
          ? new Response(
              new ReadableStream({
                cancel: () => {
                  cancelled++;
                },
              }),
              {
                status: 503,
              },
            )
          : Response.json({ messages: [] });
      },
    });
    await expect(
      client.listMessages({ query: "from:example.test" }),
    ).resolves.toEqual({ messages: [] });
    expect(calls).toBe(2);
    expect(waits).toEqual([500]);
    expect(cancelled).toBe(1);
    const started = Date.now();
    let throttledCalls = 0;
    const throttledWaits: number[] = [];
    const throttled = createGmailApiClient({
      accessToken: "synthetic-token",
      sleep: async (ms) => {
        throttledWaits.push(ms);
      },
      fetcher: async () => {
        throttledCalls++;
        return new Response("Synthetic throttled", {
          status: 429,
          headers: { "retry-after": "120" },
        });
      },
    });
    const [failed] = await Promise.allSettled([
      throttled.listMessages({ query: "from:example.test" }),
    ]);
    expect(failed?.status).toBe("rejected");
    if (failed?.status !== "rejected") return;
    expect(failed.reason).toBeInstanceOf(GmailApiError);
    if (!(failed.reason instanceof GmailApiError)) return;
    expect(failed.reason.message).toContain("Synthetic throttled");
    expect(failed.reason.retryAt).toBeGreaterThanOrEqual(started + 120_000);
    expect(throttledCalls).toBe(1);
    expect(throttledWaits).toEqual([]);
  });
});

describe("Gmail history cursor", () => {
  it("never regresses when a provider reports an older history id", () => {
    expect(maxHistoryId("100", "99")).toBe("100");
    expect(maxHistoryId("100", "101")).toBe("101");
    expect(maxHistoryId(null, undefined)).toBeNull();
  });
});

it("keeps status and Retry-After when an error payload exceeds the byte cap", async () => {
  const client = createGmailApiClient({
    accessToken: "synthetic-token",
    fetcher: async () =>
      new Response("x".repeat(33 * 1024), {
        status: 503,
        headers: { "retry-after": "120" },
      }),
  });
  await expect(client.getMessage("synthetic-source")).rejects.toMatchObject({
    status: 503,
    message: expect.stringContaining("diagnostic byte limit"),
    retryAt: expect.any(Number),
  });
});

it.each(["not delivered", "has not been delivered", "hasn't been delivered"])(
  "does not assert delivery from %s",
  (text) => expect(carrierWordingStatus(text)).not.toBe("delivered"),
);

it("reads a customer pickup as delivery, but not one still waiting", () => {
  expect(carrierWordingStatus("Package picked up by customer")).toBe(
    "delivered",
  );
  expect(
    carrierWordingStatus("Package ready to be picked up by customer"),
  ).not.toBe("delivered");
});

it("takes a single UPS package's delivery date from its subject", () => {
  expect(
    parseCarrierEmail({
      sender: "mcinfo@ups.com",
      subject: "UPS package delivered on September 2",
      text: "1z1234567890123456",
      links: [],
      receivedDay: "2026-09-02",
    })?.packages,
  ).toMatchObject([{ status: "delivered", eventDay: "2026-09-02" }]);
});

it("does not borrow Order properties from a later microdata scope", () => {
  const signals = extractStructuredSignals({
    sender: null,
    subject: null,
    text: "",
    links: [],
    receivedDay: null,
    html: `<div itemscope itemtype="https://schema.org/Order">
      <div><meta itemprop="priceCurrency" content="USD"></div>
    </div><div itemscope itemtype="https://schema.org/Order">
      <span itemprop="orderNumber">OTHER-ORDER</span>
      <span itemprop="price">190</span>
    </div>`,
  });
  expect(signals.orders).toMatchObject([
    {
      source: "microdata",
      orderNumber: null,
      totalPrice: null,
      currency: "USD",
    },
  ]);
});

it("retains the status of a lowercase printed UPS identifier in a digest", () => {
  const gap = "neutral ".repeat(80);
  const result = parseCarrierEmail({
    sender: "mcinfo@ups.com",
    subject: "UPS package digest",
    text: `delivered on September 2 1z1234567890123456 ${gap} in transit 1z9876543210987654`,
    links: [],
    receivedDay: "2026-09-02",
  });
  expect(result?.packages).toMatchObject([
    {
      trackingNumber: "1Z1234567890123456",
      status: "delivered",
      eventDay: "2026-09-02",
    },
    { trackingNumber: "1Z9876543210987654", status: "in_transit" },
  ]);
});

it("does not use forecast headings inside an explicit MAIL block", () => {
  expect(
    parseCarrierEmail({
      sender: "uspsinformeddelivery@usps.gov",
      subject: "Synthetic Informed Delivery",
      text: "MAIL\nExpected Today\n9400 1000 0000 0000 0000 01",
      links: [],
      receivedDay: "2026-09-02",
    })?.packages,
  ).toMatchObject([{ status: null, expectedDay: null }]);
});
