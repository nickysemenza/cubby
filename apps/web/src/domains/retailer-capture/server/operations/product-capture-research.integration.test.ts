import type { BrowserCommandObservation } from "@cubby/schemas/browser-repair";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { coordinatorModelFor } from "@cubby/schemas/import-run-agent";
import { importExtractionOutcome } from "@cubby/schemas/purchase-import";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { fromPartial } from "@total-typescript/shoehorn";
import { and, eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { PRODUCT_RESEARCH_PREFIX } from "~/domains/product/server/repo/unattended-product-research";
import { insertOperation } from "~/domains/run/server/repo/run-operation";
import { listRunTargetOutcomes } from "~/domains/run/server/repo/run-target";
import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import { setCfEnv } from "~/server/cf-env";
import {
  browserAgentCommand,
  browserOrderLocator,
} from "~/server/db/browser-companion-schema";
import { withTransaction } from "~/server/db/helpers/core";
import {
  product,
  runOperation,
  sourceOrderObservation,
  vendor,
} from "~/server/db/schema";

import { CAPTURE_PRODUCT_EVIDENCE } from "../repo/product-capture-target";
import {
  ORIGIN,
  pageOf,
  purchaseGapFixture,
} from "./admit-purchase-gap.fixtures";
import {
  claimNextBrowserCommand,
  reportBrowserCommandResult,
} from "./browser-command-lifecycle";
import {
  admitProductCaptureResearch,
  readProductCaptureStatus,
} from "./product-capture-research";

const PRODUCT = "Synthetic Trail Kettle";
const OTHER_PRODUCT = "Synthetic Camp Tray";
const KNOWN_ORDER = "SYN-2201";
const ITEM_ORDER = "SYN-3102";
const HISTORY = ORIGIN + "/history";
const NEXT_PAGE = HISTORY + "?page=2";
const LISTING = ORIGIN + "/products/trail-kettle";
const clock = Symbol.for("cubby.test.admission-clock-offset");

function orderProof(number: string, day: string) {
  return `Order ${number}\nOrder placed ${day}\nGrand total $20.00\nPayment method\nVisa ending in 4242 $20.00`;
}

describe("Capture Product research from a member’s accepted order", () => {
  const ctx = withTestDb();
  const { household, load, pay, partnerOf, q, report, setRepairWritesSwitch } =
    purchaseGapFixture(ctx);

  beforeEach(() => {
    Object.assign(globalThis, {
      [clock]: Date.parse("2026-08-11T18:00:00Z") - Date.now(),
    });
    setCfEnv(
      fromPartial<Env>({
        BACKGROUND_QUEUE: {
          send: async () => undefined,
          sendBatch: async () => undefined,
        },
      }),
    );
  });
  afterEach(() => {
    Reflect.deleteProperty(globalThis, clock);
    setCfEnv(undefined);
  });

  async function setup() {
    const home = await household();
    const grant = { ...home.primary, unattended: true };
    const maker = await insert(ctx.db, "vendor", { name: "Synthetic Gear" });
    const kettle = await insert(ctx.db, "product", { name: PRODUCT });
    const otherProduct = await insert(ctx.db, "product", {
      name: OTHER_PRODUCT,
    });
    const itemOrder = await home.order(ITEM_ORDER, { daysAgo: 730 });
    const known = await home.order(KNOWN_ORDER);
    await pay(home, known);
    await q()
      .update(vendor)
      .set({
        orderUrlTemplate: null,
        agentHints: { ordersListUrl: HISTORY },
      })
      .where(eq(vendor.id, home.vendor.id));

    const item = await insert(ctx.db, "expense", {
      purchaseId: itemOrder.id,
      date: itemOrder.date,
      productId: kettle.id,
      name: PRODUCT,
      cost: 1200n,
      lineBasis: "item_line",
      lineKind: "principal",
      costType: "tools",
      trade: "other",
    });
    const otherItem = await insert(ctx.db, "expense", {
      purchaseId: itemOrder.id,
      date: itemOrder.date,
      productId: otherProduct.id,
      name: OTHER_PRODUCT,
      cost: 800n,
      lineBasis: "item_line",
      lineKind: "principal",
      costType: "tools",
      trade: "other",
    });
    const digest = await sha256Hex("synthetic accepted Product receipt");
    await q()
      .insert(sourceOrderObservation)
      .values({
        ledgerPartyId: home.party.id,
        purchaseId: itemOrder.id,
        vendorId: home.vendor.id,
        orderKey: ITEM_ORDER,
        sourceKind: "mail_message",
        checksum: digest,
        contentFingerprint: digest,
        extraction: importExtractionOutcome.parse({
          status: "ready",
          candidate: {
            orderId: ITEM_ORDER,
            orderedAt: itemOrder.date,
            merchant: home.vendor.name,
            currency: "USD",
            printedGrandTotal: 20,
            payments: [],
            lines: [
              {
                title: PRODUCT,
                amount: 12,
                color: "Steel",
                quantity: 1,
                costType: "tools",
              },
              {
                title: OTHER_PRODUCT,
                amount: 8,
                quantity: 1,
                costType: "tools",
              },
            ],
          },
        }),
        productBindings: [
          { lineIndex: 0, productId: kettle.id, legacyExpenseId: item.id },
          {
            lineIndex: 1,
            productId: otherProduct.id,
            legacyExpenseId: otherItem.id,
          },
        ],
      });

    const generation = crypto.randomUUID();
    const publicRun = await insert(ctx.db, "run", {
      actorUserId: home.primary.member.userId,
      actorName: home.primary.memberName,
      actorEmail: "",
      actorLedgerPartyShortcode: home.party.shortcode,
      coordinatorModel: coordinatorModelFor("purchase_repair"),
      ledgerPartyId: home.party.id,
      purpose: "purchase_repair",
      trigger: "scheduled",
      status: "completed",
      dispatchEventId: generation,
      clientKey: PRODUCT_RESEARCH_PREFIX + digest,
      endedAt: new Date(),
      input: {
        kind: "included_product_research",
        targetKind: "product",
        mode: "investigate",
        productId: kettle.id,
        productShortcode: kettle.shortcode,
        productName: PRODUCT,
        publicResearch: true,
        vendorId: null,
        initialUrl: null,
        allowedOrigins: [],
        researchGrantId: grant.grantId,
      },
    });
    await withTransaction(ctx.db, (tx) =>
      insertOperation(tx, {
        runId: publicRun.id,
        operationId: "synthetic-public-research",
        kind: "public_product_research",
        state: "completed",
        inputFingerprint: digest,
        result: {
          generation,
          productId: kettle.id,
          result: { status: "unverified", reason: "source_unverified" },
        },
      }),
    );

    await q()
      .insert(browserOrderLocator)
      .values({
        vendorId: home.vendor.id,
        ledgerPartyId: home.party.id,
        purchaseId: known.id,
        orderKey: "order:" + KNOWN_ORDER,
        orderId: KNOWN_ORDER,
        detailUrl: pageOf(KNOWN_ORDER),
        verifiedAt: new Date(),
      });
    const loginProof = async (grantId = grant.grantId) => {
      const observed = pageOf(KNOWN_ORDER);
      const prior = await insert(ctx.db, "run", {
        actorUserId: grant.member.userId,
        actorName: grant.memberName,
        actorEmail: "",
        actorLedgerPartyShortcode: home.party.shortcode,
        coordinatorModel: coordinatorModelFor("purchase_repair"),
        ledgerPartyId: grant.member.ledgerPartyId,
        purpose: "purchase_repair",
        trigger: "manual",
        status: "completed",
        vendorId: home.vendor.id,
        vendorAccountId: home.account.id,
      });
      await q()
        .insert(browserAgentCommand)
        .values({
          runId: prior.id,
          ledgerPartyId: grant.member.ledgerPartyId,
          userId: grant.member.userId,
          targetGrantId: grantId,
          generation: crypto.randomUUID(),
          piTaskId: "synthetic-manual",
          kind: "read",
          url: observed,
          expectedHost: new URL(observed).hostname,
          status: "completed",
          expiresAt: new Date(),
          completedAt: new Date(),
          observation: {
            url: observed,
            finalUrl: observed,
            origin: ORIGIN,
            kind: "order",
            title: "Order details",
            text: orderProof(KNOWN_ORDER, known.date!),
            headings: [],
            tables: [],
            identifiers: {},
            links: [],
            images: [],
            challenge: { detected: false },
            truncated: false,
            observedAt: new Date().toISOString(),
          },
        });
    };
    await loginProof();
    const next = async () => {
      const { command } = await claimNextBrowserCommand(
        ctx.db,
        grant,
        undefined,
        true,
        true,
      );
      if (!command) throw new Error("Expected a Product Capture command");
      expect(command).toMatchObject({
        productResearch: true,
        skipImages: true,
      });
      return command;
    };
    const read = (
      command: Awaited<ReturnType<typeof next>>,
      observation: Partial<BrowserCommandObservation>,
    ) => report(grant, command, observation);
    return {
      home,
      grant,
      publicRun,
      maker,
      kettle,
      known,
      itemOrder,
      item,
      loginProof,
      next,
      read,
    };
  }

  it("proves the login, walks history to an older exact order, and files only proven listing facts", async () => {
    const { grant, home, known, kettle, maker, next, read } = await setup();
    const peer = await partnerOf(home);
    await setRepairWritesSwitch(
      ctx.db,
      { enabled: true, unattended: true },
      peer.party.id,
    );
    expect(
      await admitProductCaptureResearch(ctx.db, {
        ...peer.primary,
        unattended: true,
      }),
    ).toBeNull();
    const admitted = await load(
      await admitProductCaptureResearch(ctx.db, grant),
    );
    expect(admitted).toMatchObject({
      purpose: "product_enrichment",
      trigger: "scheduled",
      cause: "scheduled",
    });
    expect(admitted.input).toMatchObject({
      kind: "product_capture_research",
      directUrl: null,
      historyUrl: HISTORY,
    });
    expect(admitted.agentSessionId).toBeNull();
    expect(
      (await claimNextBrowserCommand(ctx.db, grant, undefined, true)).command,
    ).toBeNull();

    let command = await next();
    expect(command.url).toBe(pageOf(KNOWN_ORDER));
    await expect(
      read(command, { text: orderProof(KNOWN_ORDER, known.date!) }),
    ).resolves.toMatchObject({ accepted: true, status: "completed" });
    command = await next();
    expect(command.url).toBe(HISTORY);
    await read(command, {
      kind: "order_list",
      links: [{ ref: "next", label: "Next", kind: "other", href: NEXT_PAGE }],
    });
    command = await next();
    expect(command.url).toBe(NEXT_PAGE);
    await read(command, {
      kind: "order_list",
      links: [
        {
          ref: "exact",
          label: "Order " + ITEM_ORDER,
          kind: "order",
          href: pageOf(ITEM_ORDER),
        },
      ],
      visibleOrders: [{ orderId: ITEM_ORDER, linkRef: "exact" }],
    });
    command = await next();
    expect(command.url).toBe(pageOf(ITEM_ORDER));
    await read(command, {
      text: `Order ${ITEM_ORDER}\n${PRODUCT}\n${OTHER_PRODUCT}`,
      links: [
        {
          ref: "other-product",
          label: OTHER_PRODUCT,
          kind: "product",
          href: ORIGIN + "/products/camp-tray",
        },
        { ref: "product", label: PRODUCT, kind: "product", href: LISTING },
      ],
    });
    command = await next();
    expect(command.url).toBe(LISTING);
    const listing = await read(command, {
      kind: "product",
      title: PRODUCT,
      headings: [PRODUCT],
      text: "Brand: Synthetic Gear\nColor: Steel\nSize: 2 L",
      jsonLdSummary: JSON.stringify({
        "@type": "Product",
        name: PRODUCT,
        brand: { name: "Synthetic Gear" },
        color: "Steel",
        size: "2 L",
      }),
    });
    expect(listing).toMatchObject({ accepted: true, status: "completed" });
    const [readBack] = await q()
      .select({
        brandId: product.brandId,
        size: product.size,
        color: product.color,
      })
      .from(product)
      .where(eq(product.id, kettle.id));
    expect(readBack).toEqual({ brandId: maker.id, size: null, color: null });
    const facts = await q()
      .select({ result: runOperation.result })
      .from(runOperation)
      .where(
        and(
          eq(runOperation.runId, admitted.id),
          eq(runOperation.kind, CAPTURE_PRODUCT_EVIDENCE),
        ),
      );
    expect(facts).toMatchObject([
      {
        result: {
          facts: [
            {
              field: "brand",
              value: "Synthetic Gear",
              proof: "product_family",
              sourceUrl: LISTING,
            },
          ],
        },
      },
    ]);
    const stored = await q()
      .select({ page: browserAgentCommand.observation })
      .from(browserAgentCommand)
      .where(eq(browserAgentCommand.runId, admitted.id));
    expect(stored).toHaveLength(5);
    expect(JSON.stringify(stored)).not.toMatch(
      /4242|Grand total|Synthetic Gear/,
    );
    expect(await admitProductCaptureResearch(ctx.db, grant)).toBeNull();
    expect(
      await readProductCaptureStatus(ctx.db, grant, admitted.shortcode),
    ).toMatchObject({
      status: "completed",
      summary: "Read store evidence for Product research",
      steps: [],
    });
    expect(await listRunTargetOutcomes(ctx.db, [admitted.id])).toMatchObject([
      {
        entityKind: "product",
        entityId: kettle.id,
        outcome: "partially_verified",
      },
    ]);
  });

  it("groups a sign-in refusal and waits for newer account proof from a member visit", async () => {
    const { grant, loginProof, next } = await setup();
    const waiting = await load(
      await admitProductCaptureResearch(ctx.db, grant),
    );
    const command = await next();
    await reportBrowserCommandResult(ctx.db, grant, command.id, {
      outcome: "failed",
      claimToken: command.claimToken,
      errorCode: "login_required",
      errorMessage: "Synthetic sign-in",
    });
    expect(
      (await load(parseShortcodeFor("run", waiting.shortcode))).input,
    ).toMatchObject({
      result: "sign_in",
    });
    expect(await admitProductCaptureResearch(ctx.db, grant)).toBeNull();
    await loginProof();
    const resumed = await load(
      await admitProductCaptureResearch(ctx.db, grant),
    );
    expect(resumed.id).not.toBe(waiting.id);
    expect(resumed.input).toHaveProperty("restoredBy");
    expect((await next()).url).toBe(pageOf(KNOWN_ORDER));
  });

  it("stops a scope after unattended consent is revoked before the page returns", async () => {
    const { grant, known, next, read } = await setup();
    await load(await admitProductCaptureResearch(ctx.db, grant));
    const command = await next();
    await setRepairWritesSwitch(ctx.db, { enabled: true, unattended: false });
    expect(
      await read(command, { text: orderProof(KNOWN_ORDER, known.date!) }),
    ).toEqual({ accepted: false, status: "cancelled" });
    expect(
      (await claimNextBrowserCommand(ctx.db, grant, undefined, true, true))
        .command,
    ).toBeNull();
  });

  it("spends an interrupted page instead of reissuing its lease or starting the same Run again", async () => {
    const { grant, known, next, read } = await setup();
    const admitted = await load(
      await admitProductCaptureResearch(ctx.db, grant),
    );
    const command = await next();
    await q()
      .update(browserAgentCommand)
      .set({ claimExpiresAt: new Date(Date.now() - 1_000) })
      .where(eq(browserAgentCommand.id, command.id));
    expect(
      (await claimNextBrowserCommand(ctx.db, grant, undefined, true, true))
        .command,
    ).toBeNull();
    expect(
      await read(command, { text: orderProof(KNOWN_ORDER, known.date!) }),
    ).toEqual({ accepted: false, status: "expired" });
    expect(await admitProductCaptureResearch(ctx.db, grant)).toBeNull();
    expect(
      (await load(parseShortcodeFor("run", admitted.shortcode))).input,
    ).toMatchObject({ result: "timeout" });
  });
});
