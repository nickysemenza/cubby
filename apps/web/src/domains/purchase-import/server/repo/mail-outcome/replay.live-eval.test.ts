import type { R2Bucket, Queue } from "@cloudflare/workers-types";
import { agentConversationSchema } from "@cubby/schemas/agent-conversation";
import {
  parseEntityId,
  parseShortcodeFor,
  type LedgerPartyId,
} from "@cubby/schemas/identifiers";
import {
  importRunAgentManifest,
  EXTRACT_ORDER_TOOL,
  importRunAgentIdentity,
} from "@cubby/schemas/import-run-agent";
import { mailAttributionHeaders } from "@cubby/schemas/mailbox-research";
import { mailImportOutcome } from "@cubby/schemas/suggestion";
import {
  REPLAY_PEER_MODEL,
  supportedChatModelSchema,
} from "@cubby/schemas/values/ai/models";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { and, count, eq, inArray, or } from "drizzle-orm";
import { isEqual } from "es-toolkit";
import { liveReplayBudget } from "tooling/ai/live-replay-budget";
import {
  call,
  from,
  mcp,
  mcpRead,
  type ScriptStep,
} from "tooling/e2e/purchase-agent-script";
import {
  type ReplayTurnMeasurement,
  startSubscriptionReplay,
} from "tooling/e2e/subscription-replay";
import { localSecret } from "tooling/local-providers/local-secret";
import type { TestHarness } from "tooling/test/test-runtime";
import { withTestDb } from "tooling/test/test-setup";
import { withWorkerdRuntime } from "tooling/workerd/workerd-runtime";
import { afterAll, describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import { createPurchaseEventRecord } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { encodeOrderMailContent } from "~/domains/mail/server/repo/order-mail-content-storage";
import {
  storedMailOutcome,
  mailOutcomeOfEmailSql,
} from "~/domains/purchase-money/server/repo/mail-outcome";
import { readUndoableWrites } from "~/domains/retailer-capture/server/repo/repair-writes";
import { mcpSpan, mcpReadTiming } from "~/lib/mcp-read-timing";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import {
  CF_ACCOUNT_ID,
  testAiGatewayEnvironment,
} from "~/server/ai/gateway-metadata";
import type { Database } from "~/server/db";
import { user } from "~/server/db/auth.schema";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  aiUsage,
  auditLog,
  email as emailTable,
  expense,
  product as productTable,
  purchase,
  shipment,
  shipmentObservation,
  runOperation,
  run as runTable,
} from "~/server/db/schema";
import { captureBackgroundQueue } from "~/server/testing/background-queue";

import {
  bookedChargeFixture,
  memberImportWorld,
  retainedMailFixture,
} from "../../operations/order-import.fixtures";
import {
  observeMailReplayAttempt,
  mailReplayDisagreement,
  type MailReplayCaseReport,
} from "../../service/mail-replay-report";
import { startMailImport } from "../mail-import-run";
import {
  authorizePurchaseAgent,
  enableSyntheticMailImport,
  startScenarioHarness,
  waitFor,
} from "../purchase-agent-workerd.fixtures";

/** Source originals arrive over an ephemeral loopback socket, never files or argv. */
const replayMail = z.object({
  subject: z.string().nullable(),
  sender: z.string().nullable(),
  receivedAt: z.iso.datetime(),
  bodyText: z.string(),
  bodyHtml: z.string().nullable().default(null),
  /**
   * The original's addressing and forwarding headers. Attribution reads
   * only `mailAttributionHeaders`' subset, so any other header is dropped.
   */
  headers: z
    .record(z.string(), z.string())
    .optional()
    .transform((headers) =>
      headers
        ? mailAttributionHeaders(
            Object.fromEntries(
              Object.entries(headers).map(([name, value]) => [
                name.toLowerCase(),
                value,
              ]),
            ),
          )
        : undefined,
    ),
  /**
   * The mailbox owner production judged against: the member's LedgerParty
   * name and sign-in address. Absent, the synthetic member owns the
   * mailbox and own-mail attribution cannot match a real recipient.
   */
  owner: z.object({ name: z.string().min(1), address: z.email() }).optional(),
  baseline: mailImportOutcome,
  /** Trusted synthetic benchmark configuration, never derived from Email prose. */
  readFanout: z.array(z.string().min(1)).length(8).optional(),
  /** Existing catalog identities whose reuse is verified after settlement. */
  catalogProducts: z.array(z.string().min(1)).min(1).max(50).optional(),
});
const replayCases = z
  .array(
    replayMail.extend({
      /** Later sources share the same durable Run and mailbox. */
      followingEmails: z
        .array(
          replayMail.omit({
            readFanout: true,
            catalogProducts: true,
            owner: true,
          }),
        )
        .max(4)
        .optional(),
    }),
  )
  .min(1)
  .max(100);
const scripted = process.env.MAIL_REPLAY_SCRIPTED === "1";
const subscription = process.env.MAIL_REPLAY_SUBSCRIPTION === "1";
if (scripted && subscription)
  throw new Error("Choose a single local model peer");
if (subscription && (process.env.MAIL_REPLAY_INPUT_URL || process.env.CI))
  throw new Error("Subscription replay is local and synthetic only");
// Match the tool choices offered to the deployed Mail model. Scripted and
// Gateway comparisons keep their explicit control and treatment settings.
const readCode =
  subscription && process.env.MAIL_REPLAY_READ_CODE === undefined
    ? importRunAgentManifest.mail_import.readCode
    : process.env.MAIL_REPLAY_READ_CODE === "1";
const bulkReads = process.env.MAIL_REPLAY_BULK_READS === "1";
// Shared two-read workload; Code Mode also verifies ordinary recovery after an error.
async function transcriptTools(harness: TestHarness, runId: string) {
  const transcript = await harness
    .getWorker("cubby-job-wake-producer")
    .fetch("https://queue.test/coordinator-transcript", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        agentId: importRunAgentIdentity(runId, "mail_import"),
      }),
    });
  if (!transcript.ok)
    throw new Error(`Replay transcript refused (${transcript.status})`);
  const conversation = agentConversationSchema.parse(await transcript.json());
  const toolParts = [
    ...new Map(
      conversation.messages
        .flatMap((message) => message.parts)
        .filter((part) => part.type === "tool")
        .map((part) => [part.toolCallId, part]),
    ).values(),
  ];

  return { toolParts, conversation };
}
const serialReads =
  scripted && readCode && process.env.MAIL_REPLAY_SERIAL_READS === "1";
const lookup =
  'name => tools.mcp__cubby__entity_read({action:"resolve",input:{entity:"product",names:[name]}})';
const scriptedReads: ScriptStep[] = readCode
  ? [
      call("load-code", "tool_search", { query: "codemode", limit: 1 }),
      call("read-code-failure", "codemode", {
        code: 'throw new Error("Synthetic script failure")',
      }),
      { check: "read-code-failure", includes: "Synthetic script failure" },
      call("load-reads", "tool_search", { query: "entity_read", limit: 1 }),
      mcpRead("read-code-recovery", "entity_read", {
        action: "resolve",
        entity: "product",
        names: ["Synthetic ceramic mug"],
      }),
      call("read-code", "codemode", {
        code: `if (typeof fetch !== "undefined" || typeof process !== "undefined" || typeof require !== "undefined" || "mcp__cubby__purchase_import" in tools || "claim_next_import_work" in tools || typeof models !== "undefined") throw new Error("Unexpected sandbox authority"); const declaration = await describeTool("mcp__cubby__entity_read"); if (!declaration.includes("action")) throw new Error("Read declaration missing"); const signature = await api({query:"entity_read",namespace:"cubby"}); if (!signature.includes("mcp__cubby__entity_read")) throw new Error("Missing scoped entity lookup"); const lookup = ${lookup}; const names = ["Synthetic ceramic mug", "Synthetic tea towel"]; const matches = ${serialReads ? " [await lookup(names[0]), await lookup(names[1])]" : "await Promise.all(names.map(lookup))"}; if (!matches.every(value => typeof value === "object" && Array.isArray(value.results))) throw new Error("Expected structured read objects"); text({kind:"read-code-success",successfulReads:matches.length,matches});`,
      }),
      { check: "read-code", includes: '"calls":{"ok":2,"failed":0}' },
      { check: "read-code", includes: "read-code-success" },
      { check: "read-code", includes: '"successfulReads":2' },
    ]
  : [
      call("load-reads", "tool_search", { query: "entity_read", limit: 1 }),
      mcpRead("read-mug", "entity_read", {
        action: "resolve",
        entity: "product",
        names: ["Synthetic ceramic mug"],
      }),
      mcpRead("read-towel", "entity_read", {
        action: "resolve",
        entity: "product",
        names: ["Synthetic tea towel"],
      }),
    ];
const evaluationBudget =
  scripted || subscription ? null : await liveReplayBudget();
const inputUrl = process.env.MAIL_REPLAY_INPUT_URL;
if (process.env.CI && inputUrl)
  throw new Error("Private replay input is session-only");
if (scripted && inputUrl)
  throw new Error("Scripted replay accepts synthetic fixtures only");
const syntheticInquiry = {
  subject: "Synthetic order inquiry",
  sender: "orders@shop.example",
  receivedAt: "2026-09-20T18:00:00Z",
  bodyText:
    "I placed two identical orders. Which one does this inquiry concern? No order number or receipt is attached.",
  baseline: {
    kind: "unresolved",
    category: "identity_ambiguity",
    reason:
      "The original does not identify which of two purchases it concerns.",
  },
};
// Own mail: the To header names the seeded owner, so attribution defaults to
// the recipient and an itemized order must import.
const syntheticOwnOrder = {
  subject: "Your Synthetic Shop order SYN-1001 is confirmed",
  sender: "Synthetic Shop <orders@shop.example>",
  receivedAt: "2026-09-20T18:00:00Z",
  headers: {
    From: "Synthetic Shop <orders@shop.example>",
    To: "Sam Synthetic <sam.synthetic@example.com>",
  },
  owner: { name: "Sam Synthetic", address: "sam.synthetic@example.com" },
  bodyText: [
    "Hi Sam, thanks for your order!",
    "Order SYN-1001, placed September 20, 2026.",
    "1 x Synthetic ceramic mug: $12.00",
    "2 x Synthetic tea towel at $4.50: $9.00",
    "Subtotal: $21.00",
    "Sales tax: $1.89",
    "Order total: $22.89, charged to Visa ending 0000.",
  ].join("\n"),
  baseline: {
    kind: "imported",
    total: 22.89,
    lines: [
      { name: "Synthetic ceramic mug", cost: 12 },
      { name: "Synthetic tea towel", cost: 9 },
      { name: "Sales tax", cost: 1.89 },
    ],
  },
};
// Generic descriptions alone leave the variant open. Supply the same
// brand, model, size and color on both sides, in opposing database order.
const mug = "Northwind MUG742 ceramic mug 350 ml cobalt";
const towel = "Northwind LIN936 cotton tea towel 40x60 cm sage";
const catalogOrder = {
  ...syntheticOwnOrder,
  subject: "Order confirmed by Synthetic Shop (SYN-1001)",
  bodyText: syntheticOwnOrder.bodyText
    .replace("Synthetic ceramic mug", mug)
    .replace("Synthetic tea towel", towel),
  catalogProducts: [towel, mug],
  baseline: {
    ...syntheticOwnOrder.baseline,
    lines: [
      { name: mug, cost: 12 },
      { name: towel, cost: 9 },
      { name: "Sales tax", cost: 1.89 },
    ],
  },
};
const variantOrder = {
  ...catalogOrder,
  subject: "Your Synthetic Shop order SYN-1001 with product variants",
};
const basket = [
  { name: mug, cost: 12, qty: 1, other: mug.replace("350 ml", "500 ml") },
  { name: towel, cost: 9, qty: 2, other: towel.replace("sage", "navy") },
  {
    name: "Northwind CUP327 enamel cup 250 ml white",
    cost: 5,
    qty: 1,
    other: "Northwind CUP327 enamel cup 300 ml white",
  },
  {
    name: "Northwind MAT264 woven mat 20 cm teal",
    cost: 3,
    qty: 1,
    other: "Northwind MAT264 woven mat 20 cm amber",
  },
  {
    name: "Northwind LIN117 linen napkin 30 cm sand",
    cost: 4,
    qty: 1,
    other: "Northwind LIN117 linen napkin 40 cm sand",
  },
  {
    name: "Northwind BWL534 ceramic bowl 450 ml ivory",
    cost: 7,
    qty: 1,
    other: "Northwind BWL534 ceramic bowl 450 ml rose",
  },
];
const basketOrder = {
  ...catalogOrder,
  subject: "Your Synthetic Shop order SYN-1001 with six product variants",
  bodyText: [
    "Hi Sam, thanks for your order!",
    "Order SYN-1001, placed September 20, 2026.",
    ...basket.map(
      (b) =>
        b.qty +
        " x " +
        b.name +
        (b.qty === 2 ? " at $4.50" : "") +
        ": $" +
        b.cost.toFixed(2),
    ),
    "Subtotal: $40.00",
    "Sales tax: $3.60",
    "Order total: $43.60, charged to Visa ending 0000.",
  ].join("\n"),
  catalogProducts: basket.map((b) => b.name).reverse(),
  baseline: {
    kind: "imported",
    total: 43.6,
    lines: [
      ...basket.map(({ name, cost }) => ({ name, cost })),
      { name: "Sales tax", cost: 3.6 },
    ],
  },
};
const competitors = new Map([
  [
    variantOrder.subject,
    [mug.replace("350 ml", "500 ml"), towel.replace("sage", "navy")],
  ],
  [basketOrder.subject, basket.map((item) => item.other)],
]);
const deferredOrder = {
  ...syntheticOwnOrder,
  subject: "Synthetic Shop order SYN-1001 requires Product decisions",
};
// No order keyword precedes the ID. The sender supplies the same token in
// the hidden preview and visible receipt. Keep the indexed order case too.
const citedIdQuote = "Your purchase · SYN-1001";
const citedText = syntheticOwnOrder.bodyText.replace(
  "Order SYN-1001",
  citedIdQuote,
);
const citedOrder = {
  ...syntheticOwnOrder,
  subject: "Synthetic Shop purchase confirmation",
  bodyText: citedText,
  bodyHtml: citedText
    .split("\n")
    .map((line) => `<p>${line}</p>`)
    .join(""),
};
// A mail without a number already booked this total ten days earlier.
const equalTotalOrder = {
  ...citedOrder,
  subject: "Synthetic Shop purchase receipt",
  baseline: {
    kind: "unresolved",
    category: "identity_ambiguity",
    reason: "Another Purchase with this total may already hold the order.",
  },
};
const syntheticAttemptLimit = {
  ...syntheticInquiry,
  subject: "Synthetic malformed extraction limit",
  bodyText: "Synthetic inquiry: no order id, itemization or amount.",
  baseline: {
    kind: "unresolved",
    category: "attempt_limit",
    reason:
      "The bounded extraction and repair attempts could not establish a safe import. Retained evidence needs review.",
  },
};
const parcelOrder = "SYN-4021";
const trackingNumber = "SYN-PARCEL-4021";
function parcelNotice(event: "shipped" | "delivered", minute: number) {
  return {
    sender: syntheticOwnOrder.sender,
    headers: syntheticOwnOrder.headers,
    subject: `Order ${parcelOrder} ${event}`,
    receivedAt: `2026-09-22T18:0${minute}:00Z`,
    bodyText:
      event === "shipped"
        ? `Order ${parcelOrder} has shipped.`
        : `Order ${parcelOrder} delivered September 22, 2026. Synthetic Carrier tracking number ${trackingNumber}.`,
    baseline: {
      kind: "linked",
      event,
      purchases: [{ orderId: parcelOrder, vendor: "Synthetic Shop" }],
    },
  };
}
const parcelCase = {
  ...parcelNotice("shipped", 0),
  owner: syntheticOwnOrder.owner,
  followingEmails: [parcelNotice("delivered", 1), parcelNotice("delivered", 2)],
};
function parcelDisposition(id: string, tracked: boolean) {
  const carrier = {
    carrierId: null,
    carrierName: "Synthetic Carrier",
    trackingNumber,
  };
  return {
    kind: "linked",
    purchaseIds: [id],
    event: tracked ? "delivered" : "shipped",
    ...(tracked && {
      shipments: [
        {
          purchaseId: id,
          shipments: [
            {
              ...carrier,
              shipmentId: null,
              sourceShipmentKey: trackingNumber,
              distinctPackageEvidence: null,
              extraTrackingNumbers: [],
              purpose: "incoming",
              observations: [
                {
                  ...carrier,
                  sourceEventKey: null,
                  kind: "delivered",
                  timeBasis: "stated_event",
                  time: { kind: "date", value: "2026-09-22" },
                  rawStatus: "delivered",
                  location: null,
                },
              ],
            },
          ],
        },
      ],
    }),
  };
}
// These fixtures share the same two principal lines and tax. The catalog
// fixture must reuse both Products, while the scripts explicitly create them.
async function orderEffectGaps(
  db: ReturnType<typeof getDb>,
  runId: typeof runOperation.$inferSelect.runId,
  purchaseId: typeof purchase.$inferSelect.id,
  initialProductCount: number,
  expectedNewProducts: 0 | 2,
  basketCase: boolean,
) {
  const persistenceGaps: string[] = [];
  // A replay can balance while duplicating Products or losing
  // quantity history. Compare stored effects independently.
  const operations = await db
    .select({
      kind: runOperation.kind,
      state: runOperation.state,
    })
    .from(runOperation)
    .where(
      and(
        eq(runOperation.runId, runId),
        inArray(runOperation.kind, [
          "prepare_purchase_import",
          "commit_purchase_import",
        ]),
      ),
    );
  if (
    operations.length !== 2 ||
    new Set(operations.map((op) => op.kind)).size !== 2 ||
    operations.some((op) => op.state !== "completed")
  )
    persistenceGaps.push("import_operations");
  const lines = await db
    .select({
      id: expense.id,
      name: expense.name,
      cost: expense.cost,
      quantity: expense.productQuantity,
      product: expense.productId,
      kind: expense.lineKind,
    })
    .from(expense)
    .where(and(notDeleted(expense), eq(expense.purchaseId, purchaseId)));
  const [products] = await db
    .select({ count: count() })
    .from(productTable)
    .where(notDeleted(productTable));
  const principal = lines.filter((line) => line.kind === "principal");
  if (products!.count - initialProductCount !== expectedNewProducts)
    persistenceGaps.push("new_products");
  const expected = basketCase
    ? basket
    : [
        { cost: 12, qty: 1 },
        { cost: 9, qty: 2 },
      ];
  if (
    new Set(principal.map((line) => line.product)).size !== expected.length ||
    principal.some((line) => !line.product)
  )
    persistenceGaps.push("principal_product_identity");
  if (
    principal.length !== expected.length ||
    !expected.every((item) =>
      principal.some(
        (line) =>
          line.cost === BigInt(item.cost * 100) &&
          line.quantity === item.qty &&
          (!("name" in item) || item.name === line.name),
      ),
    ) ||
    (basketCase &&
      (lines.length !== 7 ||
        !lines.some((line) => line.kind !== "principal" && line.cost === 360n)))
  )
    persistenceGaps.push("line_quantities");
  const receipts = await db
    .select({
      id: auditLog.entityId,
      changes: auditLog.changes,
    })
    .from(auditLog)
    .where(
      and(
        eq(auditLog.action, "create"),
        inArray(auditLog.entityId, [
          purchaseId,
          ...lines.map((line) => line.id),
        ]),
      ),
    );
  const created = receipts.filter((r) => r.id === purchaseId);
  if (
    created.length !== 1 ||
    created[0]?.changes?.statedTotal?.to !== (basketCase ? "4360" : "2289")
  )
    persistenceGaps.push("purchase_history");
  if (
    lines.some((line) => {
      const entries = receipts.filter((r) => r.id === line.id);
      const changes = entries[0]?.changes;
      return (
        entries.length !== 1 ||
        changes?.cost?.to !== String(line.cost) ||
        (changes?.productId?.to ?? null) !== line.product ||
        (changes?.productQuantity?.to ?? null) !== line.quantity
      );
    })
  )
    persistenceGaps.push("line_history");

  return persistenceGaps;
}

async function verifyHostedReceipt(
  db: ReturnType<typeof getDb>,
  runId: typeof runOperation.$inferSelect.runId,
  peer: Awaited<ReturnType<typeof startSubscriptionReplay>>,
) {
  const selected = peer.selections().flat();
  expect(selected).not.toContain("research_web");
  expect(selected).not.toContain("import_extracted_order");

  expect(await db.select({ id: purchase.id }).from(purchase)).toEqual([]);
  const operations = await db
    .select({ kind: runOperation.kind })
    .from(runOperation)
    .where(eq(runOperation.runId, runId));
  expect(operations.map((op) => op.kind)).not.toContain(
    "mail_extraction_attempt",
  );
  expect(operations.filter((op) => op.kind === "mail_resolve")).toHaveLength(1);
  expect(peer.turns()).toBe(1);
}

/** The order filled the Purchase its charge booked, with one undo receipt. */
async function verifyBookedCharge(
  db: Database,
  partyId: LedgerPartyId,
  booked: Pick<typeof purchase.$inferSelect, "id" | "shortcode"> | null,
) {
  if (!booked) return;
  expect(
    await getDb(db)
      .select({ id: purchase.id, orderId: purchase.orderId })
      .from(purchase)
      .where(notDeleted(purchase)),
  ).toEqual([{ id: booked.id, orderId: "SYN-1001" }]);
  expect(
    await readUndoableWrites(
      db,
      partyId,
      parseShortcodeFor("purchase", booked.shortcode),
    ),
  ).toHaveLength(1);
}

const hostedReceipt = {
  ...syntheticOwnOrder,
  sender: "Receipts <receipts@platform.example.test>",
  subject: "Your Synthetic Garden Shop order SYN-481",
  headers: {
    ...syntheticOwnOrder.headers,
    From: "Receipts <receipts@platform.example.test>",
  },
  bodyText:
    "Synthetic Garden Shop. Order SYN-481 confirmed on September 20, 2026. One plant $15.00. Total $15.00.",
  baseline: {
    kind: "unresolved",
    category: "identity_ambiguity",
    reason: "The platform does not prove the seller.",
  },
};
// The bank booked this order's charge before its mail was read.
const bookedOrder = {
  ...syntheticOwnOrder,
  subject: "Your Synthetic Shop order SYN-1001 is paid and confirmed",
  // A fill needs the total alone on its line.
  bodyText: syntheticOwnOrder.bodyText.replace(", charged to", "\nCharged to"),
};
const handoffOrder = {
  ...deferredOrder,
  subject: "Order SYN-1001 before a separate inquiry",
  followingEmails: [
    { ...syntheticInquiry, receivedAt: "2026-09-20T18:05:00Z" },
  ],
};
const merchantReceipt = {
  ...syntheticInquiry,
  subject: "Payment received for your hosting account",
  sender: "Billing <billing@hosting.example.test>",
  bodyText:
    "Synthetic Hosting received your payment of USD 17.45 on September 20, 2026 using Visa ending 4242. This is your payment receipt. See the billing dashboard for invoice details.",
  baseline: {
    kind: "unresolved",
    category: "missing_evidence",
    reason: "No order details or reviewed posting.",
    waitingOn: {
      kind: "payment",
      amountMinor: 1745,
      currency: "USD",
      on: "2026-09-20",
      vendorId: null,
      accountId: null,
    },
  },
};
const marketingNotice = {
  ...syntheticInquiry,
  subject: "Synthetic Garden Shop: deals this week",
  bodyText:
    "Explore our spring collection and save 15% on a future purchase. Offer ends Friday.",
  baseline: { kind: "unrelated", reason: "No transaction." },
};
const accountNotice = {
  ...marketingNotice,
  subject: "Synthetic Garden Shop: your settings",
  bodyText:
    "Email alerts were turned on for your account. You can manage notifications in Settings.",
};

async function checkDismissal(
  db: ReturnType<typeof getDb>,
  subject: string | null | undefined,
  status: string,
  original: string,
) {
  if (
    inputUrl ||
    status !== "completed" ||
    (subject !== marketingNotice.subject && subject !== accountNotice.subject)
  )
    return;
  const retained = await db
    .select({
      original: emailTable.orderMailId,
      cleared: emailTable.contentClearedAt,
      classification: emailTable.classification,
    })
    .from(emailTable)
    .where(notDeleted(emailTable));
  expect(retained).toEqual([
    { original, cleared: null, classification: "related" },
  ]);
  for (const table of [purchase, expense, shipment] as const)
    expect(await db.select({ id: table.id }).from(table).limit(1)).toHaveLength(
      0,
    );
}

async function seedEqualTotal(
  db: Database,
  subject: string | null | undefined,
  owner: Pick<typeof purchase.$inferInsert, "vendorId" | "purchaserOverrideId">,
) {
  if (subject === equalTotalOrder.subject)
    await createPurchaseEventRecord(db, "purchase", {
      ...owner,
      date: "2026-09-10",
      statedTotal: moneyToMinor(syntheticOwnOrder.baseline.total),
    });
}
const equalTotalGaps = async (
  db: Database,
  subject: string | null | undefined,
) =>
  subject === equalTotalOrder.subject &&
  (await getDb(db).$count(purchase)) !== 1
    ? ["second_purchase"]
    : [];

const scenarioLabels = new Map([
  [merchantReceipt.subject, " merchant payment receipt"],
  [marketingNotice.subject, " non-actionable promotion"],
  [accountNotice.subject, " non-actionable account notice"],
  [
    "Synthetic ambiguous notice",
    " non-actionable control (ambiguous purchase)",
  ],
  [handoffOrder.subject, " deferred handoff"],
  [parcelCase.subject, " parcel lifecycle"],
  [bookedOrder.subject, " booked charge"],
  [citedOrder.subject, " cited order"],
  [equalTotalOrder.subject, " equal total"],
  [hostedReceipt.subject, " hosted receipt"],
  [catalogOrder.subject, " catalog reuse"],
  [variantOrder.subject, " catalog reuse with competing variants"],
  [basketOrder.subject, " six-line variant basket"],
  [deferredOrder.subject, " deferred decisions"],
]);
const synthetic = [
  {
    ...syntheticInquiry,
    followingEmails: [
      {
        ...syntheticInquiry,
        subject: "Synthetic shipping question",
        bodyText:
          "Which of my two identical purchases is this shipping inquiry about? Neither has a reference number.",
      },
      {
        ...syntheticInquiry,
        subject: "Synthetic invoice question",
        bodyText:
          "I have two identical purchases and no invoice number. Which one is this invoice inquiry about?",
      },
    ],
  },
  syntheticOwnOrder,
  ...(scripted ? [syntheticAttemptLimit] : []),
  parcelCase,
  citedOrder,
  ...(subscription
    ? [
        hostedReceipt,
        catalogOrder,
        variantOrder,
        basketOrder,
        bookedOrder,
        equalTotalOrder,
      ]
    : []),
  ...(scripted ? [deferredOrder, handoffOrder] : []),
  ...(subscription
    ? [
        marketingNotice,
        accountNotice,
        { ...syntheticInquiry, subject: "Synthetic ambiguous notice" },
        merchantReceipt,
      ]
    : []),
];
async function readInput() {
  if (!inputUrl) return synthetic;
  const url = new URL(inputUrl);
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1")
    throw new Error("Replay input must use the local stdin transport");
  const response = await fetch(url);
  if (!response.ok)
    throw new Error(`Replay input transport failed (${response.status})`);
  return response.json();
}
const parsed = replayCases.safeParse(await readInput());
if (!parsed.success)
  throw new Error(
    "Invalid replay input; expected retained text and a frozen outcome for every case",
  );
const cases = parsed.data;
// Without overrides a replay runs production's models.
const primary = supportedChatModelSchema.parse(
  process.env.MAIL_REPLAY_MODEL ?? importRunAgentManifest.mail_import.model,
);
// The subscription peer uses the local Codex login, never Gateway fallback.
const subscriptionModel =
  subscription && process.env.MAIL_REPLAY_MODEL ? primary : REPLAY_PEER_MODEL;
if (subscription && !subscriptionModel.startsWith("gpt-"))
  throw new Error("Subscription replay needs a Codex model");
const escalation = supportedChatModelSchema.parse(
  process.env.MAIL_REPLAY_ESCALATION_MODEL ??
    importRunAgentManifest.mail_import.escalationModel,
);
const reports: (MailReplayCaseReport & {
  /** Runtime start, and admission to settlement, in seconds. */
  seconds?: { startup: number; settle: number };
  phaseMs?: Record<string, number>;
  subscriptionTurns?: ReplayTurnMeasurement[];
})[] = [];
function commitShape(value: unknown) {
  const envelope = z.object({ operationId: z.string() }).optional();
  const args = z
    .object({
      action: z.literal("commit"),
      _runExecution: envelope,
      input: z.object({
        prepareOperationId: z.string(),
        _runExecution: envelope,
        resolutions: z.array(
          z.object({ stableOrderId: z.string().optional() }),
        ),
      }),
    })
    .safeParse(value).data;
  if (!args) return;
  const id = (args._runExecution ?? args.input._runExecution)?.operationId;
  return {
    orderIds: args.input.resolutions.filter((line) => line.stableOrderId)
      .length,
    operation:
      id === undefined
        ? "host"
        : id === args.input.prepareOperationId
          ? "prepare"
          : "explicit",
  };
}

// One case's whole budget: workerd start (minutes on a loaded host), the
// coordinator's settlement and observation. Settlement waits only until the
// reserve, so a slow case still records its report before Vitest abandons it.
const CASE_BUDGET_MS = (scripted ? 3 : 15) * 60_000;
const REPORT_RESERVE_MS = 60_000;
const DIAGNOSTIC_LOGS = 8;
const DIAGNOSTIC_CHARS = 800;
// Pi can put the entire refusal inside <harness>. Keep that text for
// synthetic calls, including ones that succeeded on the next attempt.
const replayError = (text: string | undefined) =>
  text?.slice(0, DIAGNOSTIC_CHARS);
/** A case that never reached observation: its runtime or admission failed. */
const unavailable = (caseNumber: number, failure: string) => ({
  case: caseNumber,
  fields: ["unavailable"],
  status: "infrastructure_error",
  actualModels: [],
  failure,
  failedAttempts: [],
  diagnostics: [],
  outcome: null,
  usd: {},
});

// Failure modes: replay reaches production data or Gmail; two cases share
// ledger writes; comparison publishes grades; a missing outcome counts as parity.
describe("isolated Mail coordinator replay", () => {
  const ctx = withTestDb(); // A fresh throwaway database for each case.
  const attempted = new Set<number>();
  afterAll(async () => {
    await evaluationBudget?.close();
    for (const [index] of cases.entries()) {
      if (!attempted.has(index)) continue;
      if (!reports.some((report) => report.case === index + 1))
        reports.push(
          unavailable(
            index + 1,
            `Case exceeded its ${CASE_BUDGET_MS / 60_000}-minute budget before observation`,
          ),
        );
    }
    reports.sort((a, b) => a.case - b.case);
    const disagreements = reports.filter((report) => report.fields.length);
    console.log(
      JSON.stringify({
        kind: "mail-import-replay",
        reportVersion: 2,
        costScope: "run_features_and_case_receipts",
        synthetic: !inputUrl,
        scripted,
        subscription,
        readMode: readCode ? "code" : "ordinary",
        bulkReads,
        serialReads,
        primary: subscription ? subscriptionModel : primary,
        escalation: subscription ? null : escalation,
        cases: reports.length,
        emails: reports.reduce(
          (total, report) =>
            total + 1 + (cases[report.case - 1]?.followingEmails?.length ?? 0),
          0,
        ),
        parity: reports.length - disagreements.length,
        semanticParity: reports.filter(
          (report) =>
            report.status === "completed" &&
            !report.failure &&
            report.fields.every(
              (field) => field === "reason" || field === "lines",
            ),
        ).length,
        unsuccessfulRuns: reports.filter(
          (report) => report.status !== "completed",
        ).length,
        infrastructureErrors: reports.filter(
          (report) => report.status === "infrastructure_error",
        ).length,
        actualModels: [
          ...new Set(reports.flatMap((report) => report.actualModels)),
        ],
        requestedPrimaryObservedCases: reports.filter((report) =>
          report.actualModels.includes(
            subscription ? subscriptionModel : primary,
          ),
        ).length,
        disagreements,
        measurements: reports.map((report) => ({
          case: report.case,
          sourceCount:
            1 + (cases[report.case - 1]?.followingEmails?.length ?? 0),
          seconds: report.seconds ?? null,
          phaseMs: report.phaseMs ?? null,
          subscriptionTurns: report.subscriptionTurns,
          diagnostics: report.diagnostics,
          usage: subscription ? null : (report.usage ?? null),
          // A known subtotal is not a complete cost when usage is unpriced.
          unpricedCalls: subscription
            ? null
            : (report.usage?.filter(
                (row) =>
                  row.standardCost === null &&
                  // Match AI accounting's failed-without-usage distinction.
                  !(
                    row.status === "failed" &&
                    row.inputTokens === null &&
                    row.outputTokens === null &&
                    row.cacheReadTokens === null &&
                    row.cacheWriteTokens === null
                  ),
              ).length ?? null),
        })),
        /** Known standard cost of every Run-scoped feature, not just coordination. */
        knownStandardUsd: subscription
          ? null
          : reports.map((report) => ({
              case: report.case,
              total: Object.values(report.usd).reduce(
                (sum, usd) => sum + usd,
                0,
              ),
              byModel: report.usd,
            })),
        limitations: [
          "Mechanical parity is not a human quality grade; review disagreements through authenticated MCP.",
          "Only supplied originals and explicit fixture records are present.",
          "Live Gmail and production object storage are unreachable; unavailable evidence must remain unresolved.",
          "Actual models include funding recovery; a substituted run does not establish the requested model's quality.",
        ],
      }),
    );
  });
  for (const [index, sample] of cases.entries())
    it(
      `replays case ${index + 1}${inputUrl ? "" : (scenarioLabels.get(sample.subject ?? "") ?? "")}`,
      async () => {
        attempted.add(index);
        const caseStartedAt = Date.now();
        const settleBy = caseStartedAt + CASE_BUDGET_MS - REPORT_RESERVE_MS;
        let admittedAt = caseStartedAt;
        const phaseMs: Record<string, number> = {};
        let previous = caseStartedAt;
        const onPhase = (name: string) => {
          const now = Date.now();
          phaseMs[name] = (phaseMs[name] ?? 0) + (now - previous);
          previous = now;
        };
        let completedTurns = () => 0;
        let subscriptionTurns: ReplayTurnMeasurement[] | undefined;
        let diagnose = async (): Promise<string[]> => [];
        let fanoutVerified = false;
        const persistenceGaps: string[] = [];
        const subject = inputUrl ? "" : sample.subject;
        const basketCase = subject === basketOrder.subject;
        const competing = competitors.get(subject ?? "") ?? [];
        const catalogCase =
          competing.length > 0 || subject === catalogOrder.subject;
        let followingVerified = false;
        let followingDisagreements: string[] = [];
        const catalogProductIds: Array<typeof productTable.$inferSelect.id> =
          [];
        let initialProductCount = 0;
        const queueCapture = captureBackgroundQueue();
        try {
          const { party, vendor } = await memberImportWorld(ctx.db, ctx.actor, {
            memberName: sample.owner?.name,
            ...(!inputUrl && {
              vendor: { name: "Synthetic Shop" },
            }),
          });
          const parcelTarget =
            !inputUrl && sample.subject === parcelCase.subject
              ? await createPurchaseEventRecord(ctx.db, "purchase", {
                  vendorId: vendor.id,
                  orderId: parcelOrder,
                  purchaserOverrideId: party.id,
                })
              : null;
          await seedEqualTotal(ctx.db, subject, {
            vendorId: vendor.id,
            purchaserOverrideId: party.id,
          });
          const booked =
            subject === bookedOrder.subject
              ? await bookedChargeFixture(ctx.db, ctx.actor, {
                  party,
                  vendor,
                  amount: 22.89,
                  date: "2026-09-20",
                })
              : null;
          // Insert the same models in other sizes or colors first. Only the
          // exact variants below count as a correct link.
          for (const name of competing) {
            await insertFieldsFixture(ctx.db, "product", { name });
          }
          for (const name of sample.catalogProducts ?? []) {
            const product = await insertFieldsFixture(ctx.db, "product", {
              name,
            });
            catalogProductIds.push(product.id);
          }
          if (catalogProductIds.length || scripted) {
            const [row] = await getDb(ctx.db)
              .select({ count: count() })
              .from(productTable)
              .where(notDeleted(productTable));
            initialProductCount = row!.count;
          }
          // Owner evidence is the member's sign-in address (the Gmail profile
          // is unreachable), so it carries the original recipient's address.
          if (sample.owner)
            await getDb(ctx.db)
              .update(user)
              .set({ email: sample.owner.address })
              .where(eq(user.id, ctx.actor.userId));
          const mailboxId = "synthetic-replay-mailbox";
          const sources = [sample, ...(sample.followingEmails ?? [])];
          // The frozen roster orders by id. Fresh sorted UUIDs make the
          // dependent-read source precede the ordinary follow-up sources.
          const ids = sources.map(() => crypto.randomUUID()).sort();
          const mails = await Promise.all(
            sources.map(async (source, sourceIndex) =>
              retainedMailFixture(ctx.db, {
                id: ids[sourceIndex]!,
                ledgerPartyId: party.id,
                mailboxId,
                messageId: `synthetic-replay-${index}-${sourceIndex}`,
                subject: source.subject,
                sender: source.sender,
                receivedAt: new Date(source.receivedAt),
                checksum: await sha256Hex(
                  JSON.stringify({
                    bodyText: source.bodyText,
                    bodyHtml: source.bodyHtml,
                    headers: source.headers,
                  }),
                ),
                content: {
                  snippet: null,
                  bodyText: source.bodyText,
                  bodyHtml: source.bodyHtml,
                  ...(source.headers && { headers: source.headers }),
                },
                classificationVersion: "isolated-replay-v1",
              }),
            ),
          );
          const identities = await getDb(ctx.db)
            .select({ id: emailTable.id, originalId: emailTable.orderMailId })
            .from(emailTable)
            .where(
              inArray(
                emailTable.orderMailId,
                mails.map((source) => source.id),
              ),
            );
          const emailIds = new Map(
            identities.map((source) => [source.originalId, source.id]),
          );
          await enableSyntheticMailImport(ctx, mailboxId);
          await authorizePurchaseAgent(ctx.db, ctx.actor.userId);
          const [started] = await startMailImport(ctx.db, {
            ledgerPartyId: party.id,
            userId: ctx.actor.userId,
            messageIds: mails.map((source) => source.id),
            // Explicit replay uses the selected revisions. Without them
            // admission treats this as discovery and defers overnight.
            expectedChecksums: mails.map(({ id, rawChecksum }) => ({
              orderMailId: id,
              checksum: rawChecksum,
            })),
          });
          if (!started) throw new Error("Replay admission did not start a Run");
          const runId = parseEntityId("run", started.runId);
          const [admitted] = await getDb(ctx.db)
            .select({ trigger: runTable.trigger })
            .from(runTable)
            .where(eq(runTable.id, runId));
          if (admitted?.trigger !== "foreground")
            throw new Error("Selected replay did not enter the foreground");
          const step = queueCapture.runStep(runId);
          onPhase("fixtures and admission");
          // Admission happened in Node. Forward its original blobs and exact
          // Run step to this case's isolated Worker before it claims mail.
          const dispatch = async (harness: TestHarness) => {
            const env = await harness
              .getWorker<{
                MEDIA_BUCKET: R2Bucket;
                BACKGROUND_QUEUE: Queue<typeof step>;
              }>()
              .getEnv();
            for (const mail of mails) {
              if (!mail.contentObjectKey)
                throw new Error("Replay original has no storage key");
              await env.MEDIA_BUCKET.put(
                mail.contentObjectKey,
                await encodeOrderMailContent(mail.content),
              );
            }
            await env.BACKGROUND_QUEUE.send(step);
          };
          let status = "running";
          const waitForSettlement = async (
            checkScript?: () => Promise<void>,
          ) => {
            onPhase("dispatch");
            admittedAt = Date.now();
            await waitFor(
              async () => {
                evaluationBudget?.assertActive();
                await checkScript?.();
                const [row] = await getDb(ctx.db)
                  .select({ status: runTable.status })
                  .from(runTable)
                  .where(eq(runTable.id, runId));
                status = row?.status ?? "missing";
                return status !== "running";
              },
              `Replay coordinator did not settle within the case budget (${Math.round((settleBy - caseStartedAt) / 1000)}s including runtime start)`,
              Math.max(0, settleBy - Date.now()),
            );
            onPhase("settlement");
            if (status !== "completed")
              throw new Error("Replay ended with Run status " + status);
          };
          const observe = (run: () => Promise<void>) =>
            observeMailReplayAttempt({
              caseIndex: index + 1,
              baseline: sample.baseline,
              run,
              read: async () => {
                const outcomes = await Promise.all(
                  mails.map(async (source) => {
                    const emailId = emailIds.get(source.id);
                    if (!emailId)
                      throw new Error("Replay Email identity is missing");
                    const receipts = await getDb(ctx.db)
                      .select({ result: runOperation.result })
                      .from(runOperation)
                      .where(
                        and(
                          eq(runOperation.runId, runId),
                          mailOutcomeOfEmailSql(emailId),
                        ),
                      );
                    if (status === "completed" && receipts.length !== 1)
                      throw new Error(
                        "Expected one outcome per Email, got " +
                          receipts.length,
                      );
                    const [outcome] = receipts;
                    return outcome
                      ? (storedMailOutcome.safeParse(outcome.result).data
                          ?.mailOutcome.judgment ?? null)
                      : null;
                  }),
                );
                if (
                  subscription &&
                  sample.subject === merchantReceipt.subject &&
                  (outcomes[0]?.kind !== "unresolved" ||
                    !isEqual(
                      outcomes[0].waitingOn,
                      merchantReceipt.baseline.waitingOn,
                    ))
                )
                  persistenceGaps.push("payment_wait");
                await checkDismissal(
                  getDb(ctx.db),
                  sample.subject,
                  status,
                  mails[0]!.id,
                );
                if (
                  !inputUrl &&
                  (sample.subject === citedOrder.subject ||
                    sample.subject === syntheticOwnOrder.subject ||
                    sample.subject === deferredOrder.subject ||
                    sample.subject === handoffOrder.subject ||
                    catalogCase) &&
                  status === "completed"
                ) {
                  const db = getDb(ctx.db);
                  if (sample.subject === citedOrder.subject) {
                    const claims = await db
                      .select({ result: runOperation.result })
                      .from(runOperation)
                      .where(
                        and(
                          eq(runOperation.runId, runId),
                          eq(runOperation.kind, "claim_next_work"),
                        ),
                      );
                    // The cited order must reach the writer without an indexed key.
                    const citation = z.object({
                      kind: z.literal("email"),
                      known: z.object({
                        orderIds: z.array(z.string()).length(0),
                      }),
                    });
                    if (
                      !claims.some(
                        (row) => citation.safeParse(row.result).success,
                      )
                    )
                      throw new Error(
                        "Expected a claim with an empty order index",
                      );
                  }
                  const orders = await db
                    .select({
                      id: purchase.id,
                      orderId: purchase.orderId,
                      vendorId: purchase.vendorId,
                    })
                    .from(purchase)
                    .where(notDeleted(purchase));
                  if (
                    orders.length !== 1 ||
                    orders[0]?.orderId !== "SYN-1001" ||
                    orders[0].vendorId !== vendor.id
                  )
                    persistenceGaps.push("purchase_identity");
                  if ((scripted || catalogCase) && orders.length === 1) {
                    persistenceGaps.push(
                      ...(await orderEffectGaps(
                        db,
                        runId,
                        orders[0]!.id,
                        initialProductCount,
                        scripted ? 2 : 0,
                        basketCase,
                      )),
                    );
                  }
                }
                persistenceGaps.push(
                  ...(await equalTotalGaps(ctx.db, subject)),
                );
                if (parcelTarget && status === "completed") {
                  const db = getDb(ctx.db);
                  const orders = await db.select().from(purchase);
                  const costs = await db.select().from(expense);
                  const parcels = await db.select().from(shipment);
                  const events = await db.select().from(shipmentObservation);
                  if (
                    orders.length !== 1 ||
                    orders[0]?.id !== parcelTarget.id ||
                    orders[0].purchaserOverrideId !== party.id ||
                    costs.length !== 0
                  )
                    throw new Error(
                      "Parcel notices changed the original purchase, buyer or expenses",
                    );
                  if (
                    parcels.length !== 1 ||
                    parcels[0]?.purchaseId !== parcelTarget.id ||
                    !events.length ||
                    events.some(
                      ({ event }) =>
                        event.kind !== "delivered" ||
                        event.trackingNumber !== trackingNumber,
                    )
                  )
                    throw new Error(
                      "Expected one parcel with the original delivery and tracking evidence",
                    );
                }
                const following = sources
                  .slice(1)
                  .map((source, sourceIndex) => {
                    const observed = outcomes[sourceIndex + 1];
                    return {
                      source: sourceIndex + 2,
                      ...(!inputUrl && {
                        observed: observed?.kind ?? null,
                        category:
                          observed?.kind === "unresolved"
                            ? observed.category
                            : undefined,
                      }),
                      fields: mailReplayDisagreement(
                        source.baseline,
                        observed ?? null,
                      ),
                    };
                  });
                followingVerified = following.every((source) =>
                  source.fields.every((field) => field === "reason"),
                );
                followingDisagreements = following.flatMap(
                  (source) => source.fields,
                );
                const usage = await getDb(ctx.db)
                  .select({
                    feature: aiUsage.feature,
                    model: aiUsage.model,
                    status: aiUsage.status,
                    transport: aiUsage.transport,
                    failure: aiUsage.failure,
                    standardCost: aiUsage.standardCost,
                    chargedCost: aiUsage.chargedCost,
                    gatewayLogId: aiUsage.gatewayLogId,
                    inputTokens: aiUsage.inputTokens,
                    outputTokens: aiUsage.outputTokens,
                    cacheReadTokens: aiUsage.cacheReadTokens,
                    cacheWriteTokens: aiUsage.cacheWriteTokens,
                    durationMs: aiUsage.durationMs,
                  })
                  .from(aiUsage)
                  .where(
                    or(
                      eq(aiUsage.runId, runId),
                      inArray(
                        aiUsage.gatewayLogId,
                        evaluationBudget?.receiptIds() ?? [],
                      ),
                    ),
                  )
                  .orderBy(aiUsage.createdAt);
                const [failed] = await getDb(ctx.db)
                  .select({
                    code: runTable.failureCode,
                    detail: runTable.dispatchError,
                  })
                  .from(runTable)
                  .where(eq(runTable.id, runId));
                const catalogDiagnostics: string[] = [];
                if (catalogProductIds.length) {
                  const lines = await getDb(ctx.db)
                    .select({
                      productId: expense.productId,
                      name: expense.name,
                    })
                    .from(expense)
                    .where(
                      and(
                        notDeleted(expense),
                        eq(expense.lineKind, "principal"),
                      ),
                    );
                  const [products] = await getDb(ctx.db)
                    .select({ count: count() })
                    .from(productTable)
                    .where(notDeleted(productTable));
                  const existingLinks = catalogProductIds.filter(
                    (id, index) =>
                      lines.filter(
                        (line) =>
                          line.productId === id &&
                          (inputUrl ||
                            !catalogCase ||
                            line.name === sample.catalogProducts?.[index]),
                      ).length === 1,
                  ).length;
                  const newProducts = products!.count - initialProductCount;
                  const catalogVerified =
                    lines.length === catalogProductIds.length &&
                    existingLinks === catalogProductIds.length &&
                    newProducts === 0;
                  if (!catalogVerified) persistenceGaps.push("product_links");
                  catalogDiagnostics.push(
                    `catalog reuse: ${JSON.stringify({ verified: catalogVerified, expectedProducts: catalogProductIds.length, principalLines: lines.length, linkedLines: lines.filter((line) => line.productId).length, existingLinks, newProducts })}`,
                  );
                }
                return {
                  status,
                  failure:
                    failed?.code || failed?.detail
                      ? [failed.code, failed.detail].filter(Boolean).join(": ")
                      : null,
                  outcome: outcomes[0] ?? null,
                  actualModels: scripted
                    ? []
                    : subscription
                      ? completedTurns()
                        ? [subscriptionModel]
                        : []
                      : usage
                          .filter(
                            (row) =>
                              row.status === "succeeded" &&
                              row.feature === "purchase_import_agent",
                          )
                          .map((row) => row.model),
                  failedAttempts: usage
                    .filter((row) => row.status !== "succeeded")
                    .map((row) =>
                      `${row.model} (${row.transport}): ${row.failure ?? row.status}`.slice(
                        0,
                        DIAGNOSTIC_CHARS,
                      ),
                    ),
                  diagnostics: [
                    ...(await diagnose().catch((error: unknown) => [
                      `Replay diagnostics unavailable: ${String(error).slice(0, DIAGNOSTIC_CHARS)}`,
                    ])),
                    ...catalogDiagnostics,
                    ...(sample.followingEmails
                      ? [
                          `following Emails: ${JSON.stringify({ verified: followingVerified, sources: following })}`,
                        ]
                      : []),
                  ],
                  usage: usage.map((row) => ({
                    feature: row.feature,
                    model: row.model,
                    status: row.status,
                    standardCost: row.standardCost,
                    chargedCost: row.chargedCost,
                    gatewayLogId: row.gatewayLogId,
                    inputTokens: row.inputTokens,
                    outputTokens: row.outputTokens,
                    cacheReadTokens: row.cacheReadTokens,
                    cacheWriteTokens: row.cacheWriteTokens,
                    durationMs: row.durationMs,
                  })),
                  usd: usage.reduce<Record<string, number>>((byModel, row) => {
                    byModel[row.model] =
                      (byModel[row.model] ?? 0) + (row.standardCost ?? 0);
                    return byModel;
                  }, Object.create(null)),
                };
              },
              record: (report) => {
                const now = Date.now();
                onPhase("observation");
                reports.push({
                  phaseMs,
                  subscriptionTurns,
                  ...report,
                  fields: [
                    ...new Set([
                      ...report.fields,
                      ...followingDisagreements,
                      ...persistenceGaps,
                    ]),
                  ],
                  seconds: {
                    startup: Math.round((admittedAt - caseStartedAt) / 1000),
                    settle: Math.round((now - admittedAt) / 1000),
                  },
                });
              },
            });
          let observedOutcome: z.infer<typeof mailImportOutcome> | null = null;
          if (scripted) {
            const handoff = sample.subject === handoffOrder.subject;
            const deferProducts =
              handoff || sample.subject === deferredOrder.subject;
            const decide = (id: string, lines: string[]): ScriptStep => ({
              call: id,
              tool: "mcp__cubby__purchase_import",
              args: {
                action: "commit",
                input: {
                  prepareOperationId: from(
                    "extract",
                    "preparation.operationId",
                  ),
                  resolutions: lines.map((stableLineId) => ({
                    stableLineId,
                    resolution: { kind: "new" },
                  })),
                },
              },
            });
            const afterExtraction: ScriptStep[] = deferProducts
              ? [
                  { check: "extract", includes: '"needs_resolution"' },
                  ...(handoff ? [] : [decide("incomplete", ["line-1"])]),
                  decide("decide", ["line-1", "line-2"]),
                  ...(handoff
                    ? []
                    : [
                        {
                          check: "decide",
                          includes: '"nextWork":{"kind":"none"}',
                        },
                      ]),
                ]
              : [{ check: "extract", includes: '"nextWork":{"kind":"none"}' }];
            const scenario = await startScenarioHarness(
              ctx.databaseUrl,
              {
                steps:
                  sample.subject === syntheticAttemptLimit.subject
                    ? [
                        call("claim", "claim_next_import_work"),
                        ...scriptedReads,
                        call("invalid-extract-1", EXTRACT_ORDER_TOOL),
                        call("invalid-extract-2", EXTRACT_ORDER_TOOL),
                        call("invalid-extract-3", EXTRACT_ORDER_TOOL),
                        call("done", "claim_next_import_work"),
                      ]
                    : sample.baseline.kind === "imported"
                      ? [
                          call("claim", "claim_next_import_work"),
                          ...scriptedReads,
                          call("extract", EXTRACT_ORDER_TOOL, {
                            source: {
                              kind: "mail",
                              mailboxId,
                              messageId: from("claim", "email.messageId"),
                              checksum: from("claim", "read.checksum"),
                            },
                            ...(sample.subject === citedOrder.subject
                              ? {
                                  vendorId: from(
                                    "claim",
                                    "known.senderVendor.id",
                                  ),
                                }
                              : { vendor: { name: "Synthetic Shop" } }),
                            extraction: {
                              status: "ready",
                              candidate: {
                                orderId: "SYN-1001",
                                sourceReferences: {
                                  orderId:
                                    sample.subject === citedOrder.subject
                                      ? citedIdQuote
                                      : "Order SYN-1001",
                                  orderedAt: "placed September 20, 2026",
                                  printedGrandTotal: "Order total: $22.89",
                                },
                                orderedAt: "2026-09-20",
                                merchant: "Synthetic Shop",
                                currency: "USD",
                                printedGrandTotal: 22.89,
                                lines: [
                                  {
                                    quote: "1 x Synthetic ceramic mug: $12.00",
                                    title: "Synthetic ceramic mug",
                                    amount: 12,
                                    quantity: 1,
                                    lineKind: "principal",
                                    costType: "tools",
                                  },
                                  {
                                    quote:
                                      "2 x Synthetic tea towel at $4.50: $9.00",
                                    title: "Synthetic tea towel",
                                    amount: 9,
                                    quantity: 2,
                                    lineKind: "principal",
                                    costType: "materials",
                                  },
                                  {
                                    quote: "Sales tax: $1.89",
                                    title: "Sales tax",
                                    amount: 1.89,
                                    lineKind: "tax",
                                    costType: "services",
                                  },
                                ],
                                payments: [],
                              },
                            },
                            ...(deferProducts
                              ? {}
                              : {
                                  products: [
                                    { kind: "new" },
                                    { kind: "new" },
                                    null,
                                  ],
                                }),
                          }),
                          ...afterExtraction,
                        ]
                      : [call("claim", "claim_next_import_work")],
                // Each handoff resets the transcript. Use the current claim to
                // choose a distinct operation id, even after the reset.
                sourceSteps: sample.followingEmails
                  ? sources
                      .map((_, sourceIndex) => ({
                        call: "claim",
                        path: "email.messageId",
                        includes: `synthetic-replay-${index}-${sourceIndex}`,
                        steps: [
                          ...(sourceIndex === 0 ? scriptedReads : []),
                          mcp(
                            `resolve-${sourceIndex}`,
                            "purchase_import",
                            started.runId,
                            {
                              action: "mail_resolve",
                              mailboxId,
                              messageId: from("claim", "email.messageId"),
                              checksum: from("claim", "read.checksum"),
                              disposition: parcelTarget
                                ? parcelDisposition(
                                    parcelTarget.shortcode,
                                    sourceIndex > 0,
                                  )
                                : syntheticInquiry.baseline,
                            },
                          ),
                          call(`next-${sourceIndex}`, "claim_next_import_work"),
                        ],
                      }))
                      .slice(handoff ? 1 : 0)
                  : [],
              },
              "purchase-agent",
              { coordinatorModels: { primary }, readCode, onPhase },
            );
            diagnose = async () => {
              const attempts = await getDb(ctx.db)
                .select({
                  state: runOperation.state,
                  error: runOperation.error,
                  result: runOperation.result,
                })
                .from(runOperation)
                .where(
                  and(
                    eq(runOperation.runId, runId),
                    eq(runOperation.kind, "mail_extraction_attempt"),
                  ),
                )
                .limit(4);
              const { toolParts } = await transcriptTools(
                scenario.harness,
                runId,
              );
              const spans = readCode
                ? toolParts
                    .filter((part) => part.toolName === "codemode")
                    .flatMap((part) => {
                      const parsed = z
                        .object({
                          details: z.object({
                            calls: z.array(mcpSpan),
                          }),
                        })
                        .safeParse(part.output);
                      return parsed.success ? parsed.data.details.calls : [];
                    })
                : [];
              return [
                ...(readCode
                  ? [
                      `nested MCP spans: ${JSON.stringify(spans)}`,
                      `nested MCP timing: ${JSON.stringify(mcpReadTiming(spans) ?? null)}`,
                    ]
                  : []),
                ...toolParts
                  .filter((part) => part.state === "output-error")
                  .map(
                    (part) =>
                      part.toolName + ": " + replayError(part.errorText),
                  ),
                ...scenario.harness
                  .getLogs()
                  .filter((entry) => entry.level === "error")
                  .slice(-DIAGNOSTIC_LOGS)
                  .map((entry) => entry.message.slice(0, DIAGNOSTIC_CHARS)),
                `script emitted: ${JSON.stringify(await scenario.emitted())}`,
                `script violations: ${JSON.stringify(await scenario.violations())}`,
                `attempt receipts: ${JSON.stringify(attempts)}`.slice(
                  0,
                  DIAGNOSTIC_CHARS,
                ),
              ];
            };
            try {
              observedOutcome = await observe(async () => {
                await dispatch(scenario.harness);
                await waitForSettlement(async () => {
                  const calls = await scenario.emitted();
                  if (calls.length > 16 * sources.length)
                    throw new Error(
                      "Scripted coordinator repeated work: " +
                        calls.slice(-8).join(", "),
                    );
                });
                const claims = await getDb(ctx.db)
                  .select({ result: runOperation.result })
                  .from(runOperation)
                  .where(
                    and(
                      eq(runOperation.runId, runId),
                      eq(runOperation.kind, "claim_next_work"),
                    ),
                  );
                if (sample.baseline.kind === "imported") {
                  // The host supplies the first claim. This script deliberately
                  // claims again, as a model may do after interruption.
                  const emailClaim = z.object({
                    kind: z.literal("email"),
                    email: z.object({
                      messageId: z.string(),
                      checksum: z.string(),
                    }),
                  });
                  const reads = claims.flatMap(({ result }) => {
                    const parsed = emailClaim.safeParse(result);
                    return parsed.success ? [parsed.data.email] : [];
                  });
                  const claimsFor = (n: number) =>
                    reads.filter(
                      (email) =>
                        email.messageId === `synthetic-replay-${index}-${n}` &&
                        email.checksum === mails[n]?.rawChecksum,
                    ).length;
                  if (
                    reads.length !== (handoff ? 3 : 2) ||
                    claimsFor(0) !== 2 ||
                    (handoff && claimsFor(1) !== 1)
                  )
                    throw new Error(
                      "The initial and repeated claims must agree on the original Email and checksum. Reads: " +
                        reads.length +
                        " claims: " +
                        claims.length,
                    );
                }
                const empty = z.strictObject({ kind: z.literal("none") });
                const exhausted = claims.filter(
                  (claim) => empty.safeParse(claim.result).success,
                );
                if (exhausted.length !== 1)
                  throw new Error(
                    `Expected one empty Mail claim, received ${exhausted.length}`,
                  );
                const violations = await scenario.violations();
                if (violations.length)
                  throw new Error(
                    `Scripted replay violations: ${JSON.stringify(violations)}`,
                  );
              });
            } finally {
              await scenario.close();
            }
          } else if (subscription) {
            const peer = await startSubscriptionReplay({
              synthetic: true,
              model: subscriptionModel,
              maxTurns: 16,
            });
            completedTurns = peer.completed;
            subscriptionTurns = peer.measurements;
            try {
              await withWorkerdRuntime(
                {
                  profile: "purchase-agent",
                  onPhase,
                  database: { borrowed: ctx.databaseUrl },
                  models: { agent: peer.agent },
                  coordinatorModels: { primary },
                  readCode,
                },
                async ({ harness }) => {
                  diagnose = async () => [
                    "Synthetic coordinator. CLI counts include replay instructions. Provider billing unavailable.",
                    "Subscription turns: " + peer.turns(),
                    ...peer.refusals(),
                    "Selected tools by turn: " +
                      JSON.stringify(peer.selections()),
                    "Actions and outcomes: " +
                      JSON.stringify(
                        (await transcriptTools(harness, runId)).toolParts.map(
                          (part) => ({
                            tool: part.toolName,
                            action: z
                              .object({ action: z.string() })
                              .safeParse(part.input).data?.action,
                            state: part.state,
                            ...(!inputUrl &&
                            part.toolName === "mcp__cubby__purchase_import"
                              ? { commitShape: commitShape(part.input) }
                              : {}),
                            ...(!inputUrl &&
                            part.toolName === EXTRACT_ORDER_TOOL
                              ? {
                                  verdict: z
                                    .object({
                                      kind: z.string(),
                                      reason: z.string().optional(),
                                    })
                                    .safeParse(part.output).data,
                                  decisions: z
                                    .object({
                                      products: z.array(
                                        z
                                          .object({ kind: z.string() })
                                          .nullable(),
                                      ),
                                    })
                                    .safeParse(part.input)
                                    .data?.products.map((p) => p?.kind),
                                }
                              : {}),
                            ...(!inputUrl && part.state === "output-error"
                              ? {
                                  error: replayError(part.errorText),
                                }
                              : {}),
                          }),
                        ),
                      ),
                    ...harness
                      .getLogs()
                      .filter((log) => log.level === "error")
                      .slice(-DIAGNOSTIC_LOGS)
                      .map((log) => log.message.slice(0, DIAGNOSTIC_CHARS)),
                  ];
                  observedOutcome = await observe(async () => {
                    await dispatch(harness);
                    await waitForSettlement();
                    if (sample.subject === hostedReceipt.subject)
                      await verifyHostedReceipt(getDb(ctx.db), runId, peer);
                    await verifyBookedCharge(ctx.db, party.id, booked);
                    if (!peer.completed())
                      throw new Error(
                        "No subscription turns reached the model",
                      );
                  });
                },
              );
            } finally {
              await peer.close();
            }
          } else {
            const token = localSecret(["AI_GATEWAY_API_KEY"]);
            if (!token)
              throw new Error(
                "AI_GATEWAY_API_KEY is required for real coordinator replay",
              );
            const peer = {
              main: "tooling/ai/live-gateway.ts",
              vars: {
                ACCOUNT_ID: CF_ACCOUNT_ID,
                GATEWAY_ENVIRONMENT: testAiGatewayEnvironment(process.env.CI),
              },
              secrets: { GATEWAY_TOKEN: token },
            };
            if (!evaluationBudget)
              throw new Error("Live replay requires guarded admission");
            const allowances = evaluationBudget.begin(async (receiptIds) =>
              getDb(ctx.db)
                .select({
                  gatewayLogId: aiUsage.gatewayLogId,
                  model: aiUsage.model,
                  status: aiUsage.status,
                  standardCost: aiUsage.standardCost,
                  inputTokens: aiUsage.inputTokens,
                  outputTokens: aiUsage.outputTokens,
                  cacheReadTokens: aiUsage.cacheReadTokens,
                  cacheWriteTokens: aiUsage.cacheWriteTokens,
                })
                .from(aiUsage)
                .where(
                  or(
                    eq(aiUsage.runId, runId),
                    inArray(aiUsage.gatewayLogId, receiptIds),
                  ),
                ),
            );
            await withWorkerdRuntime(
              {
                profile: "purchase-agent",
                onPhase,
                database: { borrowed: ctx.databaseUrl },
                models: {
                  agent: {
                    ...peer,
                    vars: {
                      ...peer.vars,
                      ...allowances.agent,
                      ...(sample.readFanout && {
                        READ_FANOUT_NAMES: JSON.stringify(sample.readFanout),
                        READ_FANOUT_MODE: readCode
                          ? bulkReads
                            ? "code-bulk"
                            : "code"
                          : bulkReads
                            ? "bulk"
                            : "ordinary",
                      }),
                    },
                  },
                  gateway: {
                    ...peer,
                    vars: { ...peer.vars, ...allowances.gateway },
                  },
                },
                coordinatorModels: { primary, escalation },
                readCode,
              },
              async ({ harness }) => {
                // The coordinator runs in the web Worker's Durable Object; its
                // error logs carry a failure that never reached a usage row.
                harness.clearLogs();
                diagnose = async () => {
                  const logs = harness
                    .getLogs()
                    .filter(
                      (log) =>
                        log.message.includes("[purchase-agent]") ||
                        // Better Auth's startup seed retry is not the coordinator's.
                        (log.level === "error" &&
                          !log.message.includes("[Better Auth]")),
                    )
                    .slice(-DIAGNOSTIC_LOGS)
                    .map((log) => log.message.slice(0, DIAGNOSTIC_CHARS));
                  // Consume the response before another workerd request.
                  // A missing usage summary must not erase the tool trace.
                  const peerUsage = await harness
                    .getWorker("cubby-test-model")
                    .fetch("https://model.test/usage")
                    .then((response) => response.text())
                    .catch(() => null);
                  const { toolParts, conversation } = await transcriptTools(
                    harness,
                    runId,
                  );
                  const calls = toolParts.filter(
                    (part) => part.toolName === "codemode",
                  );
                  const toolUsage = Object.fromEntries(
                    [...new Set(toolParts.map((part) => part.toolName))].map(
                      (name) => {
                        const selected = toolParts.filter(
                          (part) => part.toolName === name,
                        );
                        return [
                          name,
                          {
                            calls: selected.length,
                            errors: selected.filter(
                              (part) => part.state === "output-error",
                            ).length,
                          },
                        ];
                      },
                    ),
                  );
                  const fanoutDiagnostics: string[] = [];
                  if (sample.readFanout) {
                    const returnedNames: string[] = [];
                    const nestedNames: string[] = [];
                    let successfulNestedReads = 0;
                    const inspect = (value: unknown): void => {
                      if (typeof value === "string") {
                        try {
                          inspect(JSON.parse(value));
                        } catch {
                          /* SILENT: ordinary prose is not a structured result. */
                          if (value.includes("\n"))
                            value.split("\n").forEach(inspect);
                        }
                      } else if (Array.isArray(value)) value.forEach(inspect);
                      else if (value && typeof value === "object") {
                        const matches = z
                          .object({
                            fanoutMatches: z.array(
                              z.object({ name: z.string() }),
                            ),
                          })
                          .safeParse(value);
                        if (matches.success)
                          returnedNames.push(
                            ...matches.data.fanoutMatches.map(
                              (row) => row.name,
                            ),
                          );
                        const summary = z
                          .object({
                            calls: z.array(
                              z.object({
                                name: z.string(),
                                status: z.string(),
                                args: z.string(),
                              }),
                            ),
                          })
                          .safeParse(value);
                        if (summary.success) {
                          const successful = summary.data.calls.filter(
                            (row) =>
                              row.name === "mcp__cubby__entity_read" &&
                              row.status === "ok",
                          );
                          successfulNestedReads += successful.length;
                          for (const call of successful) {
                            let args: unknown;
                            try {
                              args = JSON.parse(call.args);
                            } catch {
                              // SILENT: truncated native previews cannot verify a requested name.
                              continue;
                            }
                            const query = z
                              .object({
                                action: z.literal("resolve"),
                                input: z.object({
                                  entity: z.literal("product"),
                                  names: z.array(z.string()),
                                }),
                              })
                              .safeParse(args);
                            if (query.success)
                              nestedNames.push(...query.data.input.names);
                          }
                        }
                        Object.values(value).forEach(inspect);
                      }
                    };
                    calls.forEach((part) => {
                      if (part.type === "tool") inspect(part.output);
                    });
                    const directNames = toolParts.flatMap((part) => {
                      if (
                        part.type !== "tool" ||
                        part.toolName !== "mcp__cubby__entity_read" ||
                        part.state !== "output-available"
                      )
                        return [];
                      const query = z
                        .object({
                          action: z.literal("resolve"),
                          input: z.object({
                            entity: z.literal("product"),
                            names: bulkReads
                              ? z.array(z.string()).length(8)
                              : z.array(z.string()).length(1),
                          }),
                        })
                        .safeParse(part.input);
                      return query.success ? query.data.input.names : [];
                    });
                    const observed = readCode ? returnedNames : directNames;
                    fanoutVerified =
                      sample.readFanout.every((name) =>
                        observed.includes(name),
                      ) &&
                      (!readCode ||
                        (successfulNestedReads ===
                          (bulkReads ? 1 : sample.readFanout.length) &&
                          sample.readFanout.every((name) =>
                            nestedNames.includes(name),
                          )));
                    fanoutDiagnostics.push(
                      `read fanout: ${JSON.stringify({ verified: fanoutVerified, directNames, returnedNames, nestedNames, successfulNestedReads })}`,
                    );
                    if (!fanoutVerified)
                      fanoutDiagnostics.push(
                        `read fanout tool evidence: ${JSON.stringify(calls).slice(0, 16000)}`,
                      );
                  }
                  return [
                    ...logs,
                    ...fanoutDiagnostics,
                    `tool usage: ${JSON.stringify(toolUsage)}`,
                    ...(!inputUrl
                      ? [
                          // Report fixture positions only. Consecutive reads may
                          // be sibling checks, pagination or duplicate work.
                          `mail access: ${JSON.stringify(
                            toolParts.flatMap(({ input }) => {
                              const call = z
                                .object({
                                  action: z.enum(["mail_read", "mail_resolve"]),
                                  input: z.object({
                                    messageId: z.string(),
                                    byteOffset: z.number().optional(),
                                    attachmentId: z.string().optional(),
                                  }),
                                })
                                .safeParse(input);
                              if (!call.success) return [];
                              const { action, input: ref } = call.data;
                              const position = sources.findIndex(
                                (_, n) =>
                                  ref.messageId ===
                                  `synthetic-replay-${index}-${n}`,
                              );
                              return [
                                {
                                  action,
                                  source: position < 0 ? null : position + 1,
                                  offset: ref.byteOffset ?? 0,
                                  attachment: !!ref.attachmentId,
                                },
                              ];
                            }),
                          )}`,
                          `tool sequence: ${JSON.stringify(
                            toolParts.map((part) => {
                              const action = z
                                .object({ action: z.string().max(60) })
                                .safeParse(part.input);
                              return [
                                part.toolName,
                                action.data?.action,
                                part.state,
                              ];
                            }),
                          )}`,
                        ]
                      : []),
                    `request context: ${JSON.stringify(conversation.messages.flatMap((message) => message.metadata?.contextBreakdown?.calls ?? []))}`,
                    peerUsage === null
                      ? "peer usage unavailable"
                      : `peer usage: ${peerUsage}`,
                    `code usage: ${JSON.stringify({ calls: calls.length, errors: calls.filter((part) => part.state === "output-error").length, failures: calls.filter((part) => part.state === "output-error").map((part) => part.errorText?.slice(0, DIAGNOSTIC_CHARS)) })}`,
                  ];
                };
                observedOutcome = await observe(async () => {
                  try {
                    await dispatch(harness);
                    await waitForSettlement();
                  } finally {
                    // Flush exact physical receipts before the report reads
                    // usage, while this case's database still exists.
                    await evaluationBudget.finish();
                  }
                });
              },
            );
          }
          const requiresRefusal =
            scripted && sample.subject === deferredOrder.subject;
          expect(
            !requiresRefusal ||
              reports
                .find((report) => report.case === index + 1)
                ?.diagnostics.some((message) =>
                  message.includes(
                    "Supply exactly one decision per required prepared line",
                  ),
                ),
            "The incomplete commit must report why Pi needs a second decision",
          ).toBe(true);
          expect(observedOutcome).not.toBeNull();
          expect(
            persistenceGaps,
            "The writer must preserve identity and evidence waits",
          ).toEqual([]);
          expect(
            !sample.followingEmails || followingVerified,
            "Every Email in the Run must retain its disposition and monetary facts",
          ).toBe(true);
          expect(
            !sample.readFanout || fanoutVerified,
            "The live model must complete the configured independent read workload",
          ).toBe(true);
          // Private cases retain report-only grading. Synthetic facts must
          // agree; free-form gap wording is not a different disposition.
          const requiredDisagreements =
            inputUrl && !sample.readFanout
              ? []
              : mailReplayDisagreement(sample.baseline, observedOutcome).filter(
                  (field) =>
                    (scripted &&
                      sample.subject === syntheticAttemptLimit.subject) ||
                    (field !== "reason" && field !== "lines"),
                );
          expect(requiredDisagreements).toEqual([]);
        } catch (error) {
          if (!reports.some((report) => report.case === index + 1))
            reports.push(unavailable(index + 1, String(error)));
          throw error;
        } finally {
          queueCapture.restore();
        }
      },
      CASE_BUDGET_MS,
    );
});
