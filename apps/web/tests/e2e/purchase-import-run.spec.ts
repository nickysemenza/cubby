import { readRetainedMail } from "~/domains/mail/server/repo/retained-mail";
import { emailImportOut } from "@cubby/schemas/email-actions";
import { importRunAgentManifest } from "@cubby/schemas/import-run-agent";
import { FAST_MODEL } from "@cubby/schemas/values/ai/models";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { eq, inArray } from "drizzle-orm";

import * as schema from "~/server/db/schema";
import { minorToDollarsSql } from "~/server/db/computed/money";
import { acceptedOrders } from "~/domains/purchase-money/server/repo/accepted-order-read";
import { operationCall } from "./support/operation";
import { getDb } from "~/server/db/helpers/core";

import {
  call,
  from,
  mcp,
  mcpRead,
  type ScriptStep,
  type ScriptValue,
} from "../../tooling/e2e/purchase-agent-script";
import type { ScenarioControls } from "../../tooling/e2e/purchase-agent-workerd-harness";
import {
  createEvidenceHarnessContext,
  fixtureUserId,
  getFixtureDb,
} from "./fixtures/core";
import {
  e2eMailContentStorage,
  seedUnimportedOrderMail,
} from "./fixtures/mail";
import {
  orderMailContentKey,
  putOrderMailContent,
} from "~/domains/mail/server/repo/order-mail-content-storage";
import {
  gotoAuthenticatedPage,
  showDetailSection,
  waitForAppHydration,
} from "./support/e2e-helpers";
import { deferredImport } from "./support/deferred-import";
import { expect, test } from "./support/e2e-test";

// Only external model judgment is scripted. Admission, Pi's tools, in-process
// MCP (purchase_import.mail_read, purchase_import, purchase_import.mail_resolve), the report commands
// and the writer run in the Worker.
test.use({ workerdProfile: "purchase-agent" });

const purchaseAgentFixtures = await deferredImport(
  () =>
    import("~/domains/purchase-import/server/repo/purchase-agent-workerd.fixtures"),
);
const runDetail = await deferredImport(
  () => import("~/domains/run/server/repo/run-detail"),
);

type Seed = Awaited<ReturnType<typeof seedUnimportedOrderMail>>;

type Source = { mailboxId: string; messageId: string; orderId: string };

/** Claim the next Email, read it, then prepare and commit its one order. */
function importOrder(
  prefix: string,
  { vendor, itemTitle }: Seed,
  source: Source,
  options: { gate?: string; productId?: ScriptValue } = {},
): ScriptStep[] {
  const checksum = from(`${prefix}-read`, "checksum");
  return [
    call(`${prefix}-claim`, "claim_next_import_work"),
    { check: `${prefix}-claim`, includes: source.messageId },
    mcpRead(`${prefix}-read`, "purchase_import_read", {
      action: "mail_read",
      mailboxId: source.mailboxId,
      messageId: source.messageId,
    }),
    ...(options.gate ? [{ gate: options.gate }] : []),
    mcp(`${prefix}-prepare`, "purchase_import", undefined, {
      action: "prepare",
      orders: [
        {
          vendorId: vendor.shortcode,
          stableOrderId: `${prefix}-order`,
          itemOperationId: `${prefix}-prepare:order`,
          source: {
            kind: "mail_message",
            externalKey: `gmail:${source.mailboxId}:${source.messageId}`,
            checksum,
          },
          evidenceChecksum: checksum,
          extractionRevision: "synthetic@1",
          extraction: {
            status: "ready",
            candidate: {
              orderId: source.orderId,
              sourceReferences: {
                orderId: `Order ${source.orderId}`,
                orderedAt: "Ordered 2026-09-10",
                printedGrandTotal: "Grand total $5.00 USD",
              },
              orderedAt: "2026-09-10T15:00:00.000Z",
              merchant: vendor.name,
              currency: "USD",
              printedGrandTotal: 5,
              lines: [
                {
                  quote: `${itemTitle}, SKU HERB-1, qty 1, $5.00`,
                  title: itemTitle,
                  amount: 5,
                  lineKind: "principal",
                  quantity: 1,
                  sku: "HERB-1",
                },
              ],
              payments: [],
            },
          },
          lineIds: [`${prefix}-order:line-1`],
          primaryDocumentImageId: null,
          screenshotImageId: null,
        },
      ],
    }),
    mcp(`${prefix}-commit`, "purchase_import", undefined, {
      action: "commit",
      prepareOperationId: `${prefix}-prepare`,
      defaultTrade: "other",
      resolutions: [
        {
          stableOrderId: `${prefix}-order`,
          stableLineId: `${prefix}-order:line-1`,
          resolution: options.productId
            ? { kind: "existing", productId: options.productId }
            : { kind: "new" },
        },
      ],
    }),
    { check: `${prefix}-commit`, includes: "created" },
  ];
}
/**
 * Retained originals in the order Pi claims them: admission locks and freezes
 * its roster through this same read, and the claim walks that roster.
 */
async function claimOrder(seed: Seed): Promise<Source[]> {
  const rows = await readRetainedMail(getFixtureDb(), {
    ledgerPartyIds: [seed.member.id],
    orderMailIds: seed.events.map(({ orderMailId }) => orderMailId),
  });
  return rows.map((row) => ({
    mailboxId: row.mailboxId,
    messageId: row.messageId,
    orderId: seed.events.find((event) => event.orderMailId === row.id)!.orderId,
  }));
}
const finished = (prefix: string): ScriptStep[] => [
  call(`${prefix}-done`, "claim_next_import_work"),
  { check: `${prefix}-done`, includes: "none" },
];

function controls(purchaseAgent: ScenarioControls | undefined) {
  if (!purchaseAgent) throw new Error("The purchase-agent harness is off");
  return purchaseAgent;
}

async function enableSeedMailImport(
  context: Awaited<ReturnType<typeof createEvidenceHarnessContext>>,
  seed: Seed,
) {
  const [source] = await readRetainedMail(context.db, {
    ledgerPartyIds: [seed.member.id],
    orderMailIds: [seed.events[0]!.orderMailId],
  });
  if (!source) throw new Error("Synthetic original is missing");
  const { enableSyntheticMailImport } = await purchaseAgentFixtures();
  return enableSyntheticMailImport(context, source.mailboxId);
}

async function vendorPurchases(
  vendorId: typeof schema.purchase.$inferSelect.vendorId,
) {
  const db = getDb(getFixtureDb());
  const purchases = await db
    .select({
      id: schema.purchase.id,
      shortcode: schema.purchase.shortcode,
      orderId: schema.purchase.orderId,
    })
    .from(schema.purchase)
    .where(eq(schema.purchase.vendorId, vendorId))
    .orderBy(schema.purchase.orderId);
  const ids = purchases.map(({ id }) => id);
  const expenses = ids.length
    ? await db
        .select({
          purchaseId: schema.expense.purchaseId,
          cost: minorToDollarsSql(schema.expense.cost, "float8"),
          lineKind: schema.expense.lineKind,
          productId: schema.expense.productId,
        })
        .from(schema.expense)
        .where(inArray(schema.expense.purchaseId, ids))
    : [];
  const sources = ids.length
    ? await db
        .select({
          purchaseId: acceptedOrders.purchaseId,
          externalKey: acceptedOrders.sourceExternalKey,
        })
        .from(acceptedOrders)
        .where(inArray(acceptedOrders.purchaseId, ids))
    : [];
  return { purchases, expenses, sources };
}

async function runByShortcode(shortcode: string) {
  const [run] = await getDb(getFixtureDb())
    .select({ id: schema.run.id, status: schema.run.status })
    .from(schema.run)
    .where(eq(schema.run.shortcode, shortcode));
  if (!run) throw new Error(`Run ${shortcode} was not saved`);
  return run;
}

async function completedRun(shortcode: string) {
  const run = await runByShortcode(shortcode);
  if (["failed", "needs_review"].includes(run.status)) {
    const { workerdDiagnostic } = await purchaseAgentFixtures();
    throw new Error(await workerdDiagnostic(getFixtureDb(), run.id, undefined));
  }
  return run.status;
}

test("imports saved order mail from its Email page and follows the live Run to the committed Purchase", async ({
  page,
  e2eRuntime,
}) => {
  const agent = controls(e2eRuntime.purchaseAgent);
  const seed = await seedUnimportedOrderMail(
    page,
    `Synthetic import vendor ${Date.now()}`,
    e2eRuntime.objectStorageUrl,
  );
  const { authorizePurchaseAgent } = await purchaseAgentFixtures();
  await authorizePurchaseAgent(getFixtureDb(), await fixtureUserId(page));
  await enableSeedMailImport(await createEvidenceHarnessContext(page), seed);
  const [claimed] = await claimOrder(seed);
  if (!claimed) throw new Error("Seeded original is missing");
  await agent.configure({
    // OpenAI credit answers first, with the fast tier's OpenAI model.
    expectedInference: {
      model: FAST_MODEL,
      effort: importRunAgentManifest.mail_import.effort,
    },
    steps: [
      ...importOrder("mail", seed, claimed, { gate: "original-read" }),
      ...finished("mail"),
    ],
  });
  // The Vendor's Emails section opens the Email inspector; open the Email's
  // own page from it, which owns its import and survives the stale-checksum
  // reload below. Its rows load once the section is in view, so arrive through
  // its anchor.
  await gotoAuthenticatedPage(
    page,
    `/vendors/${seed.vendor.shortcode}#emails`,
    page
      .locator("#emails")
      .getByText("Synthetic itemized confirmation", { exact: true }),
  );
  await page
    .locator("#emails")
    .getByRole("link", { name: "Synthetic itemized confirmation", exact: true })
    .click();
  await page
    .getByRole("complementary", { name: "Email inspector" })
    .getByRole("button", { name: "Open full email details", exact: true })
    .click();
  await expect(page).toHaveURL(
    new RegExp(`/emails/${seed.events[0]!.emailId}$`, "u"),
  );
  const importEmail = page.getByRole("button", {
    name: "Import this Email",
    exact: true,
  });
  await expect(importEmail).toBeVisible();
  const db = getDb(getFixtureDb());
  const mailStorage = e2eMailContentStorage(e2eRuntime.objectStorageUrl);
  const [source] = await readRetainedMail(
    getFixtureDb(),
    {
      ledgerPartyIds: [seed.member.id],
      orderMailIds: [seed.events[0]!.orderMailId],
    },
    undefined,
    mailStorage,
  );
  if (!source?.content?.bodyText) throw new Error("Seeded original is missing");
  // A changed original refuses the stale command and admits nothing.
  const bodyText = `${source.content.bodyText} Reference reissued.`;
  const checksum = await sha256Hex(bodyText);
  const nextContentKey = orderMailContentKey(source.id, crypto.randomUUID());
  await putOrderMailContent(mailStorage, nextContentKey, {
    ...source.content,
    bodyText,
  });
  await db
    .update(schema.orderMail)
    .set({ rawChecksum: checksum, contentObjectKey: nextContentKey })
    .where(eq(schema.orderMail.id, source.id));
  await db
    .update(schema.email)
    .set({ checksum })
    .where(eq(schema.email.orderMailId, source.id));
  await importEmail.click();
  await expect(
    page.getByText(/evidence changed; refresh before importing/u),
  ).toBeVisible();
  expect(
    await db
      .select({ runId: schema.email.runId })
      .from(schema.email)
      .where(eq(schema.email.orderMailId, source.id)),
  ).toEqual([{ runId: null }]);

  await page.reload();
  await waitForAppHydration(page);
  await importEmail.click();
  const runLink = page.locator('a[href^="/runs/RUN-"]:visible').first();
  await expect(runLink).toHaveAttribute("href", /^\/runs\/RUN-/u);
  const runShortcode = (await runLink.getAttribute("href"))?.replace(
    "/runs/",
    "",
  );
  if (!runShortcode) throw new Error("Import result has no Run");
  await runLink.click();
  await expect(page).toHaveURL(new RegExp(`/runs/${runShortcode}$`, "u"));
  // The Run's Telemetry tab counts its agent passes.
  await page.getByRole("tab", { name: "Telemetry", exact: true }).click();
  const telemetry = await showDetailSection(page, "telemetry");
  await expect(
    telemetry.getByRole("button", { name: /^Passes (?:\d+ ok|—)$/u }),
  ).toBeVisible();
  await expect.poll(async () => agent.emitted()).toContain("mail-read");
  const activeRun = await runByShortcode(runShortcode);
  expect(
    await db
      .select({ status: schema.run.status })
      .from(schema.run)
      .where(eq(schema.run.id, activeRun.id)),
  ).toEqual([{ status: "running" }]);
  expect((await vendorPurchases(seed.vendor.id)).purchases).toEqual([]);
  await agent.release("original-read");
  await expect
    .poll(async () => completedRun(runShortcode), { timeout: 0 })
    .toBe("completed");
  const run = await runByShortcode(runShortcode);
  const graph = await vendorPurchases(seed.vendor.id);
  expect(graph.purchases).toMatchObject([{ orderId: "SYN-CONFIRM-1" }]);
  expect(graph.expenses).toMatchObject([{ cost: 5, lineKind: "principal" }]);
  expect(graph.sources).toEqual([
    {
      purchaseId: graph.purchases[0]!.id,
      externalKey: `gmail:${source.mailboxId}:${source.messageId}`,
    },
  ]);
  expect(
    await db
      .select({
        runId: schema.email.runId,
        status: schema.email.status,
        checksum: schema.email.checksum,
      })
      .from(schema.email)
      .where(eq(schema.email.orderMailId, source.id)),
  ).toEqual([{ runId: run.id, status: "completed", checksum }]);
  const { loadRunDetail } = await runDetail();
  expect(
    (await loadRunDetail(getFixtureDb(), runShortcode)).targets.map(
      ({ state }) => ({
        state,
      }),
    ),
  ).toEqual([{ state: "completed" }]);
  const productId = graph.expenses[0]?.productId;
  if (!productId) throw new Error("The imported line has no Product");
  expect(
    await db
      .select({ id: schema.inventoryEntry.id })
      .from(schema.inventoryEntry)
      .where(eq(schema.inventoryEntry.productId, productId)),
  ).toEqual([]);
  expect(await agent.violations()).toEqual([]);
  const purchase = graph.purchases[0];
  if (!purchase) throw new Error("No Purchase was committed");
  await gotoAuthenticatedPage(
    page,
    `/purchases/${purchase.shortcode}`,
    page.getByRole("heading", { level: 1 }),
  );
  // The order number is the Purchase's qualifier, shown beside its title.
  await expect(page.getByText("SYN-CONFIRM-1").first()).toBeVisible();
  await expect(page.getByText("$5", { exact: true }).first()).toBeVisible();
  const expenses = await showDetailSection(page, "expenses");
  await expect(expenses.getByText(seed.itemTitle).first()).toBeVisible();
  // The imported confirmation is the Purchase's linked Email.
  const emails = await showDetailSection(page, "emails");
  await expect(
    emails.getByRole("link", { name: "Synthetic itemized confirmation" }),
  ).toBeVisible();
  await expect(emails.getByText("Linked", { exact: true })).toBeVisible();
});

test("admits several retained confirmations as separate tasks in the same Run", async ({
  page,
  e2eRuntime,
}) => {
  const agent = controls(e2eRuntime.purchaseAgent);
  const seed = await seedUnimportedOrderMail(
    page,
    `Synthetic batch import vendor ${Date.now()}`,
    e2eRuntime.objectStorageUrl,
    2,
  );
  const { authorizePurchaseAgent } = await purchaseAgentFixtures();
  await authorizePurchaseAgent(getFixtureDb(), await fixtureUserId(page));
  await enableSeedMailImport(await createEvidenceHarnessContext(page), seed);
  const [first, second] = await claimOrder(seed);
  if (!first || !second) throw new Error("Missing seeded confirmations");
  await agent.configure({
    steps: [
      ...importOrder("first", seed, first, { gate: "batch-admitted" }),
      // The second order reuses the Product the first created: prepare
      // returns it as the line's candidate.
      ...importOrder("second", seed, second, {
        productId: from(
          "second-prepare",
          "orders.0.lines.0.candidates.0.productId",
        ),
      }),
      ...finished("batch"),
    ],
  });
  const response = await operationCall(
    page.request,
    "purchaseImport.emailImport",
    {
      items: seed.events.map(({ emailId, checksum }) => ({
        id: emailId,
        expectedChecksum: checksum,
      })),
    },
  );
  expect(response.status(), await response.text()).toBe(200);
  const { runIds } = emailImportOut.parse(await response.json());
  expect(runIds).toHaveLength(1);
  const runShortcode = runIds[0]!;
  const run = await runByShortcode(runShortcode);
  const db = getDb(getFixtureDb());
  const { loadRunDetail } = await runDetail();
  // The frozen admission roster preserves every Email independently.
  expect(
    (await loadRunDetail(getFixtureDb(), runShortcode)).targets.map(
      ({ id }) => ({
        id,
      }),
    ),
  ).toEqual(
    expect.arrayContaining(
      await db
        .select({ id: schema.email.id })
        .from(schema.email)
        .where(
          inArray(
            schema.email.orderMailId,
            seed.events.map(({ orderMailId }) => orderMailId),
          ),
        ),
    ),
  );
  // Each admitted Email's page names the Run importing it.
  await gotoAuthenticatedPage(
    page,
    `/emails/${seed.events[0]!.emailId}`,
    page.locator(`a[href="/runs/${runShortcode}"]`).first(),
  );
  await page.locator(`a[href="/runs/${runShortcode}"]`).first().click();
  await expect(page).toHaveURL(new RegExp(`/runs/${runShortcode}$`, "u"));
  await agent.release("batch-admitted");
  await expect
    .poll(async () => completedRun(runShortcode), { timeout: 0 })
    .toBe("completed");
  const graph = await vendorPurchases(seed.vendor.id);
  expect(graph.purchases.map(({ orderId }) => orderId)).toEqual(
    seed.events.map(({ orderId }) => orderId).sort(),
  );
  expect(graph.expenses.map(({ cost }) => cost)).toEqual([5, 5]);
  expect(new Set(graph.expenses.map(({ productId }) => productId)).size).toBe(
    1,
  );
  expect(graph.sources).toHaveLength(2);
  const owned = await db
    .select({
      orderMailId: schema.email.orderMailId,
      runId: schema.email.runId,
      status: schema.email.status,
    })
    .from(schema.email)
    .where(
      inArray(
        schema.email.orderMailId,
        seed.events.map(({ orderMailId }) => orderMailId),
      ),
    );
  expect(owned).toHaveLength(2);
  expect(owned).toEqual(
    expect.arrayContaining(
      seed.events.map(({ orderMailId }) => ({
        orderMailId,
        runId: run.id,
        status: "completed",
      })),
    ),
  );
  expect(await agent.violations()).toEqual([]);
});
