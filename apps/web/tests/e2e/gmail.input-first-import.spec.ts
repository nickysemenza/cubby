import type { PgTable } from "drizzle-orm/pg-core";
import { relationalSql } from "~/server/db/helpers/relational-sql";
import { z } from "zod";
import { and, eq } from "drizzle-orm";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";

import * as schema from "~/server/db/schema";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { setMemberLoginParty } from "~/server/domains/ledger-party/repo/member-login";
import { account as googleAccount } from "~/server/db/auth.schema";
import { getRelationalDb } from "~/server/db/relational";
import { GMAIL_READONLY_SCOPE } from "~/lib/google-auth-constants";
import { resolveDateRange } from "~/lib/date-range-presets";
import { householdLocalDate } from "~/lib/household-date";
import { formatCalendarDay } from "~/lib/date-format";
import { createGmailApiClient } from "~/server/domains/purchase-import/repo/gmail/client";
import { ingestGmailMessages } from "~/server/domains/purchase-import/service/gmail/ingest";
import { readRetainedMail } from "~/server/domains/mail/repo/retained-mail";
import { retainedMailFixture } from "~/server/domains/purchase-import/operations/order-import.fixtures";
import {
  createEvidenceHarnessContext,
  createEntityFixture,
  ensureMemberParty,
} from "./fixtures/core";
import {
  gotoAuthenticatedPage,
  selectComboboxItem,
  showDetailSection,
} from "./support/e2e-helpers";
import { expect, test } from "./support/e2e-test";

// This journey owns real OAuth persistence and credential-backed MIME retention.
// Prepared choices and source convergence have renderer and PostgreSQL owners.
test("connects Google and retains Gmail MIME evidence without economic writes", async ({
  page,
  e2eRuntime,
}) => {
  const provider = e2eRuntime.googleProvider;
  if (!provider) throw new Error("Gmail journey requires its local provider");
  const token = `gmail-${Date.now()}`;
  const messageId = `synthetic-message-${token}`;
  const sender = "orders@synthetic-retailer.example.test";
  const subject = `Order SYN-${token}`;
  const bodyText = `Order SYN-${token} placed. Total USD 42.50.`;
  const { db, actor } = await createEvidenceHarnessContext(page);
  const database = getDb(db);
  const member = await ensureMemberParty(
    page,
    `Synthetic Gmail member ${token}`,
  );
  await setMemberLoginParty(
    db,
    actor.userId,
    parseShortcodeFor("ledgerParty", member.shortcode),
    actor,
  );
  const vendorName = `Synthetic Gmail retailer ${token}`;
  const seededVendor = await createEntityFixture(page, "vendor", {
    name: vendorName,
    website: "https://synthetic-retailer.example.test",
    orderEmailSenders: [sender],
  });
  const session = z
    .object({ user: z.object({ email: z.email() }) })
    .parse(await (await page.request.get("/api/auth/get-session")).json());
  provider.configure({
    email: session.user.email,
    message: {
      id: messageId,
      threadId: `synthetic-thread-${token}`,
      historyId: "1",
      internalDate: String(Date.parse("2026-09-10T12:30:00Z")),
      payload: {
        mimeType: "text/plain",
        headers: [
          { name: "From", value: sender },
          { name: "Subject", value: subject },
        ],
        body: { data: Buffer.from(bodyText).toString("base64url") },
      },
    },
    classification: {
      events: [
        {
          event: "placed",
          orderId: `SYN-${token}`,
          amount: 42.5,
          currency: "USD",
          occurredAt: "2026-09-10T12:00:00.000Z",
        },
      ],
    },
  });
  await gotoAuthenticatedPage(page, "/settings");
  await showDetailSection(page, "purchase-email");
  const disconnect = page.getByRole("button", {
    name: "Disconnect Google & Gmail",
    exact: true,
  });
  await expect(
    page.getByRole("button", {
      name: /^(?:Connect|Disconnect) Google & Gmail$/u,
    }),
  ).toBeEnabled();
  if (await disconnect.isVisible()) await disconnect.click();
  const connect = page.getByRole("button", {
    name: "Connect Google & Gmail",
    exact: true,
  });
  await expect(connect).toBeEnabled();
  await connect.click();
  await expect(
    page.getByRole("heading", { name: "Synthetic Google consent" }),
  ).toBeVisible();
  await page
    .getByRole("button", {
      name: "Grant read-only Gmail access",
      exact: true,
    })
    .click();
  await expect(disconnect).toBeVisible();
  const accounts = z
    .array(
      z
        .object({
          providerId: z.string(),
          scopes: z.array(z.string()).optional(),
        })
        .loose(),
    )
    .parse(await (await page.request.get("/api/auth/list-accounts")).json());
  expect(accounts.some((account) => account.providerId === "google")).toBe(
    true,
  );
  const connected = await getRelationalDb(database).query.account.findFirst({
    where: {
      RAW: (table: PgTable) =>
        relationalSql(
          table,
          and(
            eq(googleAccount.userId, actor.userId),
            eq(googleAccount.providerId, "google"),
          ),
        ),
    },
  });
  if (!connected?.accessToken)
    throw new Error("Google callback did not retain its access token");
  const client = createGmailApiClient({
    accessToken: connected.accessToken,
    baseUrl: `${provider.url}/gmail/v1/`,
  });
  const discovered = await client.listMessages({
    query: "-in:spam -in:trash -in:sent -in:drafts",
  });
  expect(discovered.messages?.map((message) => message.id)).toContain(
    messageId,
  );
  expect(connected.scope?.split(",")).toContain(GMAIL_READONLY_SCOPE);
  const ingested = await ingestGmailMessages(db, client, {
    ledgerPartyId: member.id,
    mailboxId: connected.accountId,
    messageIds: [messageId],
    triage: async () => "related",
  });
  const retained = await readRetainedMail(db, {
    ledgerPartyIds: [member.id],
    mailboxId: connected.accountId,
    messageId,
  });
  expect(retained).toMatchObject([
    {
      id: ingested.orderMailIds[0],
      ledgerPartyId: member.id,
      mailboxId: connected.accountId,
      messageId,
      sender,
      subject,
      content: { bodyText },
    },
  ]);
  expect(retained).toHaveLength(1);
  // Acquiring an original must not book spend or claim household ownership.
  expect(
    await getRelationalDb(database).query.purchase.findMany({
      where: {
        RAW: (table: PgTable) =>
          relationalSql(table, notDeleted(schema.purchase)),
      },
      columns: { id: true },
    }),
  ).toEqual([]);
  expect(
    await getRelationalDb(database).query.expense.findMany({
      where: {
        RAW: (table: PgTable) =>
          relationalSql(table, notDeleted(schema.expense)),
      },
      columns: { id: true },
    }),
  ).toEqual([]);
  expect(
    await getRelationalDb(database).query.inventoryEntry.findMany({
      where: {
        RAW: (table: PgTable) =>
          relationalSql(table, notDeleted(schema.inventoryEntry)),
      },
      columns: { id: true },
    }),
  ).toEqual([]);
  expect(provider.events()).toEqual(
    expect.arrayContaining([
      "GET /authorize",
      "POST /token",
      "GET /jwks",
      "GET /gmail/v1/users/me/messages",
      `GET /gmail/v1/users/me/messages/${messageId}`,
    ]),
  );
  const sharedSender =
    "store+1000010000100001000010000100001@t.shopifyemail.com";
  await retainedMailFixture(db, {
    ledgerPartyId: member.id,
    mailboxId: connected.accountId,
    messageId: `synthetic-platform-${token}`,
    checksum: "c".repeat(64),
    sender: `Synthetic Cafe <${sharedSender}>`,
    subject: "Synthetic Cafe receipt",
  });
  await retainedMailFixture(db, {
    ledgerPartyId: member.id,
    mailboxId: connected.accountId,
    messageId: `synthetic-generic-${token}`,
    checksum: "d".repeat(64),
    sender: "Synthetic Relay <noreply@order.online>",
    subject: "Synthetic seller receipt",
  });
  await gotoAuthenticatedPage(page, "/settings");
  await showDetailSection(page, "mail-import");
  const coverageLink = page.getByRole("link", {
    name: "Mail coverage & vendors",
  });
  // Revealing content-visibility sections can move the target during the
  // first scroll; settle that layout before Playwright calculates its click.
  await coverageLink.scrollIntoViewIfNeeded();
  await coverageLink.click({ trial: true });
  await coverageLink.click();
  await expect(
    page.getByRole("heading", { name: "Sources", exact: true }),
  ).toBeVisible();
  const coverage = page.getByRole("table", {
    name: "Mail coverage by Vendor and mailbox",
  });
  await expect(
    page.getByRole("list", { name: "Mailbox health", exact: true }),
  ).toBeVisible();
  await page
    .getByRole("button", { name: /^Unattributed senders/ })
    .first()
    .click();
  const needingAttribution = page.getByRole("region", {
    name: "Senders needing attribution",
    exact: true,
  });
  await needingAttribution
    .getByRole("button", { name: sharedSender, exact: true })
    .click();
  await expect(
    page
      .getByText(`from:"${sharedSender}"`, { exact: true })
      .filter({ visible: true })
      .first(),
  ).toBeVisible();
  await expect(
    page.getByRole("region", { name: "Sender attribution", exact: true }),
  ).toBeVisible();
  await selectComboboxItem(
    page,
    page.getByRole("combobox", { name: "Seller Vendor", exact: true }),
    vendorName,
  );
  await page
    .getByRole("button", { name: "Confirm Vendor", exact: true })
    .click();
  await expect(
    page.getByRole("button", { name: "All senders", exact: true }),
  ).toHaveCount(0);
  await expect(needingAttribution).toBeVisible();
  await expect(
    needingAttribution.getByRole("button", { name: sharedSender, exact: true }),
  ).toHaveCount(0);
  const [mappedVendor] = await database
    .select({ senders: schema.vendor.orderEmailSenders })
    .from(schema.vendor)
    .where(eq(schema.vendor.shortcode, seededVendor.id));
  expect(mappedVendor?.senders).toEqual(expect.arrayContaining([sharedSender]));
  await page
    .getByRole("button", { name: "Close inspector", exact: true })
    .click();
  const row = coverage.getByRole("row").filter({ hasText: vendorName });
  await expect(row).toBeVisible();
  // The confirmed sender gives the Vendor a search, so it leaves Can't search.
  await page.getByRole("tab", { name: /Can't search/ }).click();
  await expect(page).toHaveURL(/view=cant_search/);
  await expect(row).toBeHidden();
  await page.getByRole("tab", { name: /All Vendors/ }).click();
  // The State cell opens the inspector; the Vendor cell holds record links.
  const cell = row.getByRole("cell").nth(1);
  await cell.click();
  const searches = page.getByRole("region", { name: "Searches", exact: true });
  await expect(
    searches.getByText(`from:${sender}`, { exact: true }),
  ).toBeVisible();
  await searches
    .getByRole("button", { name: sharedSender, exact: true })
    .click();
  await expect(
    page.getByRole("region", { name: "Sender attribution", exact: true }),
  ).toContainText("Member address decision");
  await page.setViewportSize({ width: 390, height: 844 });
  await test.info().attach("Vendor sender phone inspector", {
    body: await page.screenshot(),
    contentType: "image/png",
  });
  await page
    .getByRole("button", { name: "Close inspector", exact: true })
    .click();
  await page.setViewportSize({ width: 1280, height: 900 });
  await test.info().attach("Mail coverage desktop grid", {
    body: await coverage.screenshot(),
    contentType: "image/png",
  });
  await cell.click();
  await expect(
    page.getByRole("button", { name: "Import next", exact: true }),
  ).toBeEnabled();
  await expect(page.getByLabel("From", { exact: true })).toHaveValue("");
  await expect(page.getByLabel("Through", { exact: true })).toHaveValue(
    formatCalendarDay(householdLocalDate(), "dateShort"),
  );
  const from = page.getByLabel("From", { exact: true });
  await from.fill("1 year ago");
  await from.press("Enter");
  await expect(from).not.toHaveValue("1 year ago");
  await expect(from).not.toHaveValue("");
  const selectedDate = await from.inputValue();
  await page
    .getByRole("button", { name: "Refresh coverage", exact: true })
    .click();
  await expect(from).toHaveValue(selectedDate);
  await page
    .getByRole("button", { name: "Check Gmail matches", exact: true })
    .click();
  await expect(
    page.getByText("1 matching message", { exact: true }),
  ).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  const previewRequests = provider
    .events()
    .filter((event) => event === "GET /gmail/v1/users/me/messages").length;
  await from.fill("2 years ago");
  await from.press("Enter");
  await expect
    .poll(
      () =>
        provider
          .events()
          .filter((event) => event === "GET /gmail/v1/users/me/messages")
          .length,
    )
    .toBe(previewRequests + 1);
  await expect(
    page.getByText("1 matching message", { exact: true }),
  ).toBeVisible();
  await page
    .getByRole("button", { name: "Range shortcuts", exact: true })
    .click();
  await page
    .getByRole("menuitem", { name: "All history", exact: true })
    .click();
  await expect(from).toHaveValue("");
  await expect(page.getByLabel("Through", { exact: true })).toHaveValue("");
  await page
    .getByRole("button", { name: "Range shortcuts", exact: true })
    .click();
  await page.getByRole("menuitem", { name: "Past month", exact: true }).click();
  const monthStart = resolveDateRange("1m").dateFrom;
  if (!monthStart) throw new Error("Past month must have a start date");
  await expect(from).toHaveValue(formatCalendarDay(monthStart, "dateShort"));
  await from.fill("invalid draft");
  await from.press("Enter");
  await expect(from).toHaveAttribute("aria-invalid", "true");
  await page
    .getByRole("button", { name: "Range shortcuts", exact: true })
    .click();
  await page.getByRole("menuitem", { name: "Past month", exact: true }).click();
  await expect(from).toHaveValue(formatCalendarDay(monthStart, "dateShort"));
  await expect(from).toHaveAttribute("aria-invalid", "false");
});
