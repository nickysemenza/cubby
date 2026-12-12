import type { LedgerPartyId } from "@cubby/schemas/identifiers";
import { mailAttributionHeaders } from "@cubby/schemas/mailbox-research";
import { describe, expect, it } from "vite-plus/test";

import type {
  MailOwnerContext,
  MailOwnerEvidence,
} from "~/server/domains/purchase-import/repo/mail-owner-types";

import { normalizeMailAddress, isOwnMail } from "./mail-owner";
import { purchaserProof } from "./purchaser-evidence";

const evidence: MailOwnerEvidence = {
  owner: {
    name: "Sam Example",
    addresses: ["Sam.Example@gmail.com", "sam@home.example.test"],
  },
  householdMembers: [
    { name: "Alex Example", addresses: ["alex@home.example.test"] },
  ],
};

const mail = (
  headers: Record<string, string>,
  overrides: { subject?: string; bodyText?: string } = {},
) => ({
  sender: headers.from ?? null,
  subject: overrides.subject ?? "Your order SYN-100 has shipped",
  content: {
    headers,
    bodyText: overrides.bodyText ?? "Order SYN-100: synthetic kettle $24.00",
    bodyHtml: null,
    snippet: null,
  },
});

const vendorToOwner = {
  from: "Kettle Shop <orders@kettle.example>",
  to: "samexample+orders@googlemail.com",
  "delivered-to": "samexample@gmail.com",
};

describe("normalizeMailAddress", () => {
  it("folds Gmail dots, +tags and googlemail.com", () => {
    expect(normalizeMailAddress(" Sam.Example+Shop@GoogleMail.com ")).toBe(
      "samexample@gmail.com",
    );
  });

  it("keeps dots outside Gmail but drops +tags", () => {
    expect(normalizeMailAddress("Sam.Example+shop@Home.Example.test")).toBe(
      "sam.example@home.example.test",
    );
  });

  it("rejects text without a mailbox", () => {
    expect(normalizeMailAddress("undisclosed-recipients")).toBeNull();
  });
});

describe("isOwnMail", () => {
  it("attributes a vendor's mail to the owner's own address", () => {
    expect(isOwnMail(mail(vendorToOwner), evidence, null)).toBe(true);
  });

  it("leaves a forwarding header to the model", () => {
    expect(
      isOwnMail(
        mail({ ...vendorToOwner, "x-forwarded-to": "samexample@gmail.com" }),
        evidence,
        null,
      ),
    ).toBe(false);
  });

  it("leaves a Fwd: subject or forwarded body to the model", () => {
    expect(
      isOwnMail(
        mail(vendorToOwner, { subject: "Fwd: Your order SYN-100" }),
        evidence,
        null,
      ),
    ).toBe(false);
    expect(
      isOwnMail(
        mail(vendorToOwner, {
          bodyText: "---------- Forwarded message ---------\nOrder SYN-100",
        }),
        evidence,
        null,
      ),
    ).toBe(false);
  });

  it("leaves Cc-only delivery to the model", () => {
    expect(
      isOwnMail(
        mail({
          from: "orders@kettle.example",
          to: "friend@elsewhere.example.test",
          cc: "sam@home.example.test",
          "delivered-to": "samexample@gmail.com",
        }),
        evidence,
        null,
      ),
    ).toBe(false);
  });

  it("leaves a household member's mail to the model", () => {
    expect(
      isOwnMail(
        mail({
          from: "Alex Example <alex@home.example.test>",
          to: "sam@home.example.test",
        }),
        evidence,
        null,
      ),
    ).toBe(false);
  });

  it("treats any X-Forwarded-* or Resent-* header as forwarding", () => {
    for (const name of ["X-Forwarded-Message-Id", "Resent-Message-ID"])
      expect(
        isOwnMail(
          mail({ ...vendorToOwner, [name.toLowerCase()]: "<syn-1@example>" }),
          evidence,
          null,
        ),
      ).toBe(false);
  });

  // Regression: trimming transport headers from reads and judgment evidence
  // must keep every forwarding header, or a forwarded copy looks like own
  // mail and auto-imports as the recipient's purchase.
  it("keeps a forwarded copy forwarded after the attribution header trim", () => {
    for (const name of [
      "x-forwarded-message-id",
      "x-forwarded-by",
      "resent-sender",
      "x-google-original-from",
    ]) {
      const headers = mailAttributionHeaders({
        ...vendorToOwner,
        [name]: "<syn-1@example>",
        "dkim-signature": "v=1; synthetic",
        received: "from mx.example",
      });
      expect(headers).toHaveProperty(name);
      expect(headers).not.toHaveProperty("dkim-signature");
      expect(isOwnMail(mail(headers), evidence, null)).toBe(false);
    }
  });

  it("sees a forwarded marker that only the HTML body carries", () => {
    expect(
      isOwnMail(
        mail(vendorToOwner, { bodyText: "" }),
        evidence,
        "---------- Forwarded message ---------\nFrom: orders@kettle.example",
      ),
    ).toBe(false);
  });

  it("matches only the addr-spec, never a quoted display name", () => {
    expect(
      isOwnMail(
        mail({
          from: "orders@kettle.example",
          to: '"sam@home.example.test" <friend@elsewhere.example.test>',
        }),
        evidence,
        null,
      ),
    ).toBe(false);
    expect(
      isOwnMail(
        mail({
          from: '"Kettle (orders)" <orders@kettle.example>',
          to: 'Friend <friend@elsewhere.example.test>, "Sam" <sam@home.example.test>',
        }),
        evidence,
        null,
      ),
    ).toBe(true);
  });

  it("ignores addresses inside nested comments", () => {
    expect(
      isOwnMail(
        mail({
          from: "orders@kettle.example",
          to: "friend@elsewhere.example.test (note (nested),sam@home.example.test,rest)",
        }),
        evidence,
        null,
      ),
    ).toBe(false);
  });

  it("decides nothing without owner evidence", () => {
    expect(isOwnMail(mail(vendorToOwner), null, null)).toBe(false);
  });
});

describe("purchaserProof", () => {
  const owner: MailOwnerContext = {
    evidence,
    warnings: [],
    members: [
      {
        name: "Alex Example",
        addresses: ["alex@home.example.test"],
        partyId: "LPY-ALEX" as LedgerPartyId,
        mailImport: false,
      },
    ],
  };
  const base = {
    sourcePartyId: "LPY-SAM" as LedgerPartyId,
    htmlText: null,
    owner,
    judgment: null,
    orderId: "SYN-100",
  };

  it.each([
    "receipts@messaging.squareup.com",
    "receipts@mail.memberful.com",
    "receipts@shopifyemail.com",
    "receipts@stripe.com",
    "receipts@exploretock.com",
    "receipts@email.seller.example",
  ])("attributes a direct order receipt from %s to the owner", (from) => {
    expect(
      purchaserProof({ ...base, mail: mail({ ...vendorToOwner, from }) }),
    ).toEqual({ partyId: base.sourcePartyId, basis: "direct_mail" });
  });

  it.each<[string, Record<string, string>]>([
    ["personal sender", { from: "receipts@gmail.com" }],
    ["personal sender header", { sender: "receipts@icloud.com" }],
    ["household sender", { from: "alex@home.example.test" }],
    ["household Cc", { cc: "alex@home.example.test" }],
    ["household Bcc", { bcc: "alex@home.example.test" }],
    ["forwarded copy", { "x-forwarded-to": "samexample@gmail.com" }],
  ])("holds a receipt with %s", (_, headers) => {
    expect(
      purchaserProof({
        ...base,
        mail: mail({ ...vendorToOwner, ...headers }),
      }),
    ).toEqual({ absent: "ambiguous" });
  });

  it("holds third-party mail despite a signed-in quote without an order id", () => {
    expect(
      purchaserProof({
        ...base,
        judgment: "third_party",
        orderId: null,
        mail: mail(vendorToOwner),
        session: {
          partyId: "LPY-SAM" as LedgerPartyId,
          quote: "Order placed",
          sellerSite: true,
        },
      }),
    ).toEqual({ absent: "ambiguous" });
  });
});
