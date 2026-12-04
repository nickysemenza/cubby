import { fromPartial } from "@total-typescript/shoehorn";
import { describe, expect, it, vi } from "vitest";

import { INBOUND_EMAIL_MAX_RAW_BYTES } from "~/server/domains/mail/policy/inbound-email";

import { runEmailInvocation, type InboundEmailMessage } from "./email";

const INBOX = "inbox@cubby.nickysemenza.com";
const VALID_AUTH =
  "mx.cloudflare.net; spf=pass smtp.mailfrom=alice@example.com; dkim=pass header.d=example.com header.s=s1; dmarc=pass header.from=example.com";

function makeEnv(
  overrides: Partial<Env> & { INBOUND_EMAIL_ALLOWED_SENDERS?: string } = {},
): Env {
  return fromPartial<Env & { INBOUND_EMAIL_ALLOWED_SENDERS?: string }>({
    INBOUND_EMAIL_ADDRESS: INBOX,
    INBOUND_EMAIL_ALLOWED_SENDERS: "alice@example.com,bob@example.com",
    HYPERDRIVE_BACKGROUND: {
      connectionString: "postgres://synthetic:synthetic@localhost:5432/cubby",
    },
    CF_VERSION_METADATA: { id: "test-version", tag: "", timestamp: "" },
    ...overrides,
  });
}

function makeMessage(options: {
  from?: string;
  to?: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array;
  rawSize?: number;
}): { message: InboundEmailMessage; rejections: string[] } {
  const bytes =
    options.body instanceof Uint8Array
      ? options.body
      : new TextEncoder().encode(
          options.body ??
            "From: Alice <alice@example.com>\r\nTo: inbox@cubby.nickysemenza.com\r\nSubject: Test\r\nMessage-ID: <msg-1@example.com>\r\n\r\nHello",
        );
  const rejections: string[] = [];
  const raw = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
  return {
    rejections,
    message: {
      from: options.from ?? "alice@example.com",
      to: options.to ?? INBOX,
      headers: new Headers(
        options.headers ?? {
          "authentication-results": VALID_AUTH,
          "return-path": "<alice@example.com>",
        },
      ),
      raw,
      rawSize: options.rawSize ?? bytes.byteLength,
      setReject(reason: string) {
        rejections.push(reason);
      },
    },
  };
}

describe("Cloudflare inbound email worker", () => {
  it("rejects unauthorized spam sender without touching Postgres/Hyperdrive", async () => {
    const withDb = vi.fn();
    const ingest = vi.fn();
    const { message, rejections } = makeMessage({
      from: "spammer@untrusted.example",
      headers: {
        "authentication-results":
          "mx.cloudflare.net; spf=pass smtp.mailfrom=spammer@untrusted.example; dkim=pass header.d=untrusted.example",
      },
    });

    await runEmailInvocation(message, makeEnv(), { withDb, ingest });

    expect(rejections).toHaveLength(1);
    expect(withDb).not.toHaveBeenCalled();
    expect(ingest).not.toHaveBeenCalled();
  });

  it("rejects SPF/DKIM failure without touching Postgres/Hyperdrive", async () => {
    const withDb = vi.fn();
    const ingest = vi.fn();
    const { message, rejections } = makeMessage({
      from: "alice@example.com",
      headers: {
        "authentication-results":
          "mx.cloudflare.net; spf=fail smtp.mailfrom=alice@example.com; dkim=fail header.d=example.com",
      },
    });

    await runEmailInvocation(message, makeEnv(), { withDb, ingest });

    expect(rejections).toHaveLength(1);
    expect(rejections[0]).toMatch(/SPF/i);
    expect(withDb).not.toHaveBeenCalled();
    expect(ingest).not.toHaveBeenCalled();
  });

  it("rejects wrong recipient address without touching Postgres/Hyperdrive", async () => {
    const withDb = vi.fn();
    const { message, rejections } = makeMessage({
      to: "random@cubby.nickysemenza.com",
    });

    await runEmailInvocation(message, makeEnv(), { withDb });

    expect(rejections).toHaveLength(1);
    expect(withDb).not.toHaveBeenCalled();
  });

  it("rejects when actual streamed bytes exceed raw cap even if rawSize lies", async () => {
    const withDb = vi.fn();
    const oversized = new Uint8Array(INBOUND_EMAIL_MAX_RAW_BYTES + 128);
    const { message, rejections } = makeMessage({
      body: oversized,
      rawSize: 1024,
    });

    await runEmailInvocation(message, makeEnv(), { withDb });

    expect(rejections).toHaveLength(1);
    expect(rejections[0]).toMatch(/size/i);
    expect(withDb).not.toHaveBeenCalled();
  });

  it("ingests verified member forward through background Hyperdrive pool", async () => {
    const dbConnections: string[] = [];
    const withDb = async <T>(
      conn: string,
      work: () => Promise<T>,
    ): Promise<T> => {
      dbConnections.push(conn);
      return work();
    };
    const ingest = vi.fn(async () => ({
      outcome: "ingested" as const,
      emailId: "22222222-2222-4222-8222-222222222222",
      shortcode: "EML-1001",
      orderMailId: "33333333-3333-4333-8333-333333333333",
      messageId: "mid-abc",
      tag: "manual",
      tagRoute: "tagged_other" as const,
      attachmentCount: 1,
      uploadedAttachmentCount: 1,
      skippedAttachmentCount: 0,
      purchaseImportAdmitted: false,
    }));
    const recordWrite = vi.fn(async () => undefined);

    const { message, rejections } = makeMessage({
      to: "inbox+manual@cubby.nickysemenza.com",
    });

    await runEmailInvocation(message, makeEnv(), {
      withDb,
      ingest,
      recordWrite,
    });

    expect(rejections).toHaveLength(0);
    expect(dbConnections).toEqual([
      "postgres://synthetic:synthetic@localhost:5432/cubby",
    ]);
    expect(ingest).toHaveBeenCalledTimes(1);
    expect(recordWrite).toHaveBeenCalledWith("kernel");
  });
});
