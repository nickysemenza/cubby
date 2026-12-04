import { describe, expect, it } from "vitest";

import {
  classifyInboundTag,
  deriveInboundMessageId,
  INBOUND_EMAIL_MAX_RAW_BYTES,
  parseAllowedInboundSenders,
  parseInboundRecipient,
  verifyAuthenticationResults,
  verifyInboundEnvelope,
} from "./inbound-email";

const INBOX = "inbox@cubby.nickysemenza.com";
const ALLOWED = "alice@example.com, bob-alias@example.net=bob@example.com";

const VALID_AUTH_HEADER =
  "mx.cloudflare.net; dkim=pass header.d=example.com header.s=selector1 header.b=abcdef; spf=pass (mx.cloudflare.net: domain of alice@example.com designates 198.51.100.10 as permitted sender) smtp.mailfrom=alice@example.com; dmarc=pass (p=reject) header.from=example.com";

describe("inbound email policy", () => {
  it("parses allowed senders and explicit sender=member alias mappings", () => {
    const allowed = parseAllowedInboundSenders(
      "Alice@Example.com, bob-alias@example.net=Bob@Example.com;\ninvalid-entry",
    );
    expect(allowed.get("alice@example.com")).toBe("alice@example.com");
    expect(allowed.get("bob-alias@example.net")).toBe("bob@example.com");
    expect(allowed.size).toBe(2);
  });

  it("validates recipient address and +tag subaddressing", () => {
    expect(
      parseInboundRecipient("inbox@cubby.nickysemenza.com", INBOX),
    ).toEqual({
      ok: true,
      inboxAddress: INBOX,
      recipientAddress: INBOX,
      tag: null,
    });
    expect(
      parseInboundRecipient("Inbox+Recipe@cubby.nickysemenza.com", INBOX),
    ).toEqual({
      ok: true,
      inboxAddress: INBOX,
      recipientAddress: "inbox+recipe@cubby.nickysemenza.com",
      tag: "recipe",
    });
    expect(
      parseInboundRecipient("inbox@cubby.nickysemenza.com", INBOX, "Manual"),
    ).toEqual({
      ok: true,
      inboxAddress: INBOX,
      recipientAddress: INBOX,
      tag: "manual",
    });
    expect(
      parseInboundRecipient("other@cubby.nickysemenza.com", INBOX).ok,
    ).toBe(false);
    expect(parseInboundRecipient("inbox@other.example", INBOX).ok).toBe(false);
    expect(
      parseInboundRecipient("inbox+@cubby.nickysemenza.com", INBOX).ok,
    ).toBe(false);
  });

  it("routes purchase tags separately from untagged and other tags", () => {
    expect(classifyInboundTag("purchase")).toBe("purchase");
    expect(classifyInboundTag("receipt")).toBe("purchase");
    expect(classifyInboundTag("order")).toBe("purchase");
    expect(classifyInboundTag(null)).toBe("untagged");
    expect(classifyInboundTag("recipe")).toBe("tagged_other");
    expect(classifyInboundTag("manual")).toBe("tagged_other");
  });

  it("fails closed on missing, failed, unaligned, or forged Authentication-Results", () => {
    expect(
      verifyAuthenticationResults(VALID_AUTH_HEADER, "alice@example.com"),
    ).toEqual({ ok: true, authservId: "mx.cloudflare.net" });

    // Missing header
    expect(verifyAuthenticationResults(null, "alice@example.com").ok).toBe(
      false,
    );

    // SPF failure
    expect(
      verifyAuthenticationResults(
        "mx.cloudflare.net; spf=fail smtp.mailfrom=alice@example.com; dkim=pass header.d=example.com",
        "alice@example.com",
      ).ok,
    ).toBe(false);

    // SPF softfail
    expect(
      verifyAuthenticationResults(
        "mx.cloudflare.net; spf=softfail smtp.mailfrom=alice@example.com; dkim=pass header.d=example.com",
        "alice@example.com",
      ).ok,
    ).toBe(false);

    // DKIM failure
    expect(
      verifyAuthenticationResults(
        "mx.cloudflare.net; spf=pass smtp.mailfrom=alice@example.com; dkim=fail header.d=example.com",
        "alice@example.com",
      ).ok,
    ).toBe(false);

    // DKIM signed by an unrelated domain
    expect(
      verifyAuthenticationResults(
        "mx.cloudflare.net; spf=pass smtp.mailfrom=alice@example.com; dkim=pass header.d=attacker.example",
        "alice@example.com",
      ).ok,
    ).toBe(false);

    // DMARC failure
    expect(
      verifyAuthenticationResults(
        "mx.cloudflare.net; spf=pass smtp.mailfrom=alice@example.com; dkim=pass header.d=example.com; dmarc=fail",
        "alice@example.com",
      ).ok,
    ).toBe(false);

    // Spoofed lower Authentication-Results appended after Cloudflare's failing topmost header
    expect(
      verifyAuthenticationResults(
        "mx.cloudflare.net; spf=fail smtp.mailfrom=alice@example.com; dkim=none, fake.mx.example; spf=pass smtp.mailfrom=alice@example.com; dkim=pass header.d=example.com",
        "alice@example.com",
      ).ok,
    ).toBe(false);

    // Subdomain DKIM alignment is accepted
    expect(
      verifyAuthenticationResults(
        "mx.cloudflare.net; spf=pass smtp.mailfrom=alice@example.com; dkim=pass header.d=mail.example.com",
        "alice@example.com",
      ).ok,
    ).toBe(true);
  });

  it("verifies full inbound envelope and fails closed on Return-Path or size violations", () => {
    const valid = verifyInboundEnvelope({
      from: "alice@example.com",
      to: "inbox+recipe@cubby.nickysemenza.com",
      rawSize: 4096,
      headers: new Headers({
        "authentication-results": VALID_AUTH_HEADER,
        "return-path": "<alice@example.com>",
      }),
      configuredInbox: INBOX,
      allowedSendersRaw: ALLOWED,
    });
    expect(valid).toEqual({
      ok: true,
      inboxAddress: INBOX,
      recipientAddress: "inbox+recipe@cubby.nickysemenza.com",
      tag: "recipe",
      tagRoute: "tagged_other",
      verifiedSender: "alice@example.com",
      memberEmail: "alice@example.com",
      authservId: "mx.cloudflare.net",
    });

    const badReturnPath = verifyInboundEnvelope({
      from: "alice@example.com",
      to: INBOX,
      rawSize: 4096,
      headers: new Headers({
        "authentication-results": VALID_AUTH_HEADER,
        "return-path": "<spoofed@attacker.example>",
      }),
      configuredInbox: INBOX,
      allowedSendersRaw: ALLOWED,
    });
    expect(badReturnPath).toMatchObject({
      ok: false,
      code: "return_path_mismatch",
    });

    const withoutAllowlist = verifyInboundEnvelope({
      from: "alice@example.com",
      to: INBOX,
      rawSize: 4096,
      headers: new Headers({
        "authentication-results": VALID_AUTH_HEADER,
        "return-path": "<alice@example.com>",
      }),
      configuredInbox: INBOX,
    });
    expect(withoutAllowlist).toMatchObject({
      ok: true,
      verifiedSender: "alice@example.com",
      memberEmail: "alice@example.com",
    });

    const oversized = verifyInboundEnvelope({
      from: "alice@example.com",
      to: INBOX,
      rawSize: INBOUND_EMAIL_MAX_RAW_BYTES + 1,
      headers: new Headers({
        "authentication-results": VALID_AUTH_HEADER,
      }),
      configuredInbox: INBOX,
      allowedSendersRaw: ALLOWED,
    });
    expect(oversized).toMatchObject({
      ok: false,
      code: "message_too_large",
    });
  });

  it("derives deterministic colon-free message ids from Message-ID or raw bytes", async () => {
    const raw = new TextEncoder().encode("Subject: Test\r\n\r\nHello");
    const idA = await deriveInboundMessageId(
      "<Order-123:456@mail.example.com>",
      raw,
    );
    const idB = await deriveInboundMessageId(
      "  order-123:456@MAIL.EXAMPLE.COM  ",
      raw,
    );
    expect(idA).toBe(idB);
    expect(idA).not.toContain(":");
    expect(idA.startsWith("mid-")).toBe(true);

    const fallback = await deriveInboundMessageId(null, raw);
    expect(fallback.startsWith("raw-")).toBe(true);
    expect(fallback).toBe(await deriveInboundMessageId("", raw));
  });
});
