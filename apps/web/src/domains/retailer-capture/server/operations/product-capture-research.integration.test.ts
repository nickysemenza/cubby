import type { BrowserCommandObservation } from "@cubby/schemas/browser-repair";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { coordinatorModelFor } from "@cubby/schemas/import-run-agent";
import { importExtractionOutcome } from "@cubby/schemas/purchase-import";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { fromPartial } from "@total-typescript/shoehorn";
import { and, eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { lockProductResearchTarget } from "~/domains/product/server/repo/product-research-facts";
import { PRODUCT_RESEARCH_PREFIX } from "~/domains/product/server/repo/unattended-product-research";
import { insertOperation } from "~/domains/run/server/repo/run-operation";
import { listRunTargetOutcomes } from "~/domains/run/server/repo/run-target";
import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import { setCfEnv } from "~/server/cf-env";
import { user } from "~/server/db/auth.schema";
import {
  browserAgentCommand,
  browserOrderLocator,
} from "~/server/db/browser-companion-schema";
import { withTransaction } from "~/server/db/helpers/core";
import { withMoneyLock } from "~/server/db/money-lock";
import {
  entityExternalId,
  externalSource,
  product,
  run,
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
  respondProductCaptureIntervention,
} from "./product-capture-research";

const PRODUCT = "Synthetic Trail Kettle";
const OTHER_PRODUCT = "Synthetic Camp Tray";
const KNOWN_ORDER = "SYN-2201";
const ITEM_ORDER = "SYN-3102";
const HISTORY = ORIGIN + "/history";
const NEXT_PAGE = HISTORY + "?page=2";
const LISTING = ORIGIN + "/products/trail-kettle";
const ACCOUNT_EMAIL = "capture-member@example.test";
const SUBDOMAIN = "https://shop.store.example";
const TEMPLATE_HISTORY = SUBDOMAIN + "/account/orders";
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

  async function setup(firstTime = false, confirmedColor?: string) {
    const home = await household();
    const grant = { ...home.primary, unattended: true };
    const maker = await insert(ctx.db, "vendor", { name: "Synthetic Gear" });
    const kettle = await insert(ctx.db, "product", {
      name: PRODUCT,
      ...(confirmedColor && { color: confirmedColor }),
    });
    const otherProduct = await insert(ctx.db, "product", {
      name: OTHER_PRODUCT,
    });
    const itemOrder = await home.order(ITEM_ORDER, {
      daysAgo: firstTime ? 1 : 730,
    });
    const known = await home.order(KNOWN_ORDER);
    if (!firstTime) await pay(home, known);
    await q()
      .update(user)
      .set({ email: ACCOUNT_EMAIL, emailVerified: true })
      .where(eq(user.id, ctx.actor.userId));
    await q()
      .update(vendor)
      .set({
        orderUrlTemplate: firstTime
          ? TEMPLATE_HISTORY + "/{orderId}"
          : ORIGIN + "/orders/{orderId}",
        ...(firstTime ? { browserDomains: [] } : {}),
        agentHints: { ordersListUrl: firstTime ? null : HISTORY },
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
                ...(!confirmedColor && { color: "Steel" }),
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

    async function recordPublicResult(targetProduct: typeof kettle) {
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
        cause: "scheduled",
        status: "completed",
        dispatchEventId: generation,
        clientKey: PRODUCT_RESEARCH_PREFIX + generation,
        endedAt: new Date(),
        input: {
          kind: "included_product_research",
          targetKind: "product",
          mode: "investigate",
          productId: targetProduct.id,
          productShortcode: targetProduct.shortcode,
          productName: targetProduct.name,
          publicResearch: true,
          vendorId: null,
          initialUrl: null,
          allowedOrigins: [],
          researchGrantId: grant.grantId,
        },
      });
      await withMoneyLock(ctx.db, (db) =>
        withTransaction(db, async (tx) => {
          const target = await lockProductResearchTarget(tx, targetProduct.id);
          if (!target) throw new Error("Missing synthetic research target");
          await insertOperation(tx, {
            runId: publicRun.id,
            operationId: "synthetic-public-research",
            kind: "public_product_research",
            state: "completed",
            inputFingerprint: digest,
            result: {
              generation,
              productId: targetProduct.id,
              writeRevision: target.revision,
              result: { status: "unverified", reason: "source_unverified" },
            },
          });
        }),
      );
      return publicRun;
    }
    const publicRun = await recordPublicResult(kettle);

    if (!firstTime)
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
    if (!firstTime) await loginProof();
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
      otherProduct,
      recordPublicResult,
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
      directUrl: pageOf(ITEM_ORDER),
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

  it("groups sign-in and rechecks the account automatically after the member’s tab clears it", async () => {
    const { grant, known, next, read } = await setup();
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
    const status = await readProductCaptureStatus(
      ctx.db,
      grant,
      waiting.shortcode,
    );
    expect(status?.pendingIntervention).toMatchObject({
      kind: "sign_in",
      interventionId: command.id,
    });
    const response = {
      action: "continue",
      interventionId: command.id,
      taskId: command.id,
    } as const;
    expect(
      await respondProductCaptureIntervention(
        ctx.db,
        grant,
        waiting.shortcode,
        response,
        false,
      ),
    ).toMatchObject({ accepted: false });
    expect(
      await respondProductCaptureIntervention(
        ctx.db,
        grant,
        waiting.shortcode,
        response,
        true,
      ),
    ).toMatchObject({ accepted: true });
    expect(
      await respondProductCaptureIntervention(
        ctx.db,
        grant,
        waiting.shortcode,
        response,
        true,
      ),
    ).toMatchObject({ accepted: false });
    const proof = await next();
    expect(proof.url).toBe(pageOf(KNOWN_ORDER));
    const resumed = await load(proof.runShortcode);
    expect(resumed.input).toHaveProperty("recoveryOf", waiting.id);
    expect(proof.runShortcode).not.toBe(waiting.shortcode);
    await read(proof, { text: orderProof(KNOWN_ORDER, known.date!) });
    expect((await next()).url).toBe(HISTORY);
  });

  it("finds eligible work beyond a full page of newer unbound public results", async () => {
    const { grant, home, publicRun } = await setup();
    for (let index = 0; index < 24; index++) {
      const productId = crypto.randomUUID();
      const generation = crypto.randomUUID();
      const recent = await insert(ctx.db, "run", {
        actorUserId: grant.member.userId,
        actorName: grant.memberName,
        actorEmail: ACCOUNT_EMAIL,
        actorLedgerPartyShortcode: home.party.shortcode,
        coordinatorModel: coordinatorModelFor("purchase_repair"),
        ledgerPartyId: home.party.id,
        purpose: "purchase_repair",
        trigger: "scheduled",
        cause: "scheduled",
        status: "completed",
        dispatchEventId: generation,
        clientKey: PRODUCT_RESEARCH_PREFIX + generation,
        endedAt: new Date(Date.now() + 1_000 + index),
        input: fromPartial({ kind: "included_product_research", productId }),
      });
      await withTransaction(ctx.db, (tx) =>
        insertOperation(tx, {
          runId: recent.id,
          operationId: "synthetic-public",
          kind: "public_product_research",
          state: "completed",
          inputFingerprint: "a".repeat(64),
          result: { generation, productId, result: { status: "unverified" } },
        }),
      );
    }
    const scan: Parameters<typeof admitProductCaptureResearch>[3] = {
      after: null,
    };
    expect(
      await admitProductCaptureResearch(ctx.db, grant, undefined, scan),
    ).toBeNull();
    expect(scan.next).toBeTruthy();
    const admitted = await load(
      await admitProductCaptureResearch(ctx.db, grant, undefined, {
        after: scan.next ?? null,
      }),
    );
    expect(admitted.input).toHaveProperty("publicRunId", publicRun.id);
  });

  it("does not browse after the Product changes beyond the public proof", async () => {
    const { kettle, grant } = await setup();
    await q()
      .update(product)
      .set({ model: "Member corrected model" })
      .where(eq(product.id, kettle.id));
    expect(await admitProductCaptureResearch(ctx.db, grant)).toBeNull();
    expect(
      (await claimNextBrowserCommand(ctx.db, grant, undefined, true, true))
        .command,
    ).toBeNull();
  });

  it.each(["redirect", "missing direct page", "rejected redirect"] as const)(
    "proves a first-time unpaid order after a %s using the exact history link",
    async (path) => {
      const { grant, itemOrder, next, read, maker, kettle } = await setup(true);
      await q()
        .insert(externalSource)
        .values({ slug: "gtin", label: "GTIN" })
        .onConflictDoNothing();
      const admitted = await load(
        await admitProductCaptureResearch(ctx.db, grant),
      );
      const command = await next();
      const opaque = TEMPLATE_HISTORY + "/detail/z4pq5";
      const listing = SUBDOMAIN + "/products/kettle";
      expect(command).toMatchObject({
        url: TEMPLATE_HISTORY + "/" + ITEM_ORDER,
        productResearchHistory: TEMPLATE_HISTORY,
      });
      if (path === "rejected redirect") {
        await reportBrowserCommandResult(ctx.db, grant, command.id, {
          outcome: "failed",
          claimToken: command.claimToken,
          errorCode: "host_changed",
          errorMessage: "Page redirected to a different host.",
        });
      } else if (path === "missing direct page") {
        await read(command, {
          kind: "page",
          origin: SUBDOMAIN,
          title: "Page not found",
          text: "Page not found",
        });
      }
      const history = path === "redirect" ? command : await next();
      expect(history.url).toBe(
        path === "redirect" ? command.url : TEMPLATE_HISTORY,
      );
      await read(history, {
        kind: "order_list",
        origin: SUBDOMAIN,
        finalUrl: TEMPLATE_HISTORY,
        visibleOrders: [{ orderId: ITEM_ORDER, linkRef: "exact" }],
        links: [
          { kind: "order", href: opaque, label: ITEM_ORDER, ref: "exact" },
        ],
      });
      const exact = await next();
      expect(exact.url).toBe(opaque);
      await read(exact, {
        origin: SUBDOMAIN,
        text: `Order ${ITEM_ORDER}\nOrder placed ${itemOrder.date}\nAccount email: ${ACCOUNT_EMAIL}\nGrand total $20.00\n${PRODUCT}`,
        tables: [
          {
            rows: [
              ["Item", "SKU"],
              [PRODUCT, "KETTLE-2L"],
            ],
          },
        ],
        links: [
          { kind: "product", href: listing, label: PRODUCT, ref: "product" },
        ],
      });
      const item = await next();
      expect(item.url).toBe(listing);
      await read(item, {
        origin: SUBDOMAIN,
        kind: "product",
        title: PRODUCT,
        headings: [PRODUCT],
        text: "Brand: Synthetic Gear\nSKU: KETTLE-2L\nUPC: 036000291452",
        jsonLdSummary: JSON.stringify({
          "@type": "Product",
          name: PRODUCT,
          brand: "Synthetic Gear",
          sku: "KETTLE-2L",
          gtin12: "036000291452",
        }),
      });
      const [updated] = await q()
        .select({ brandId: product.brandId })
        .from(product)
        .where(eq(product.id, kettle.id));
      expect(updated?.brandId).toBe(maker.id);
      const identifiers = await q()
        .select({ externalId: entityExternalId.externalId })
        .from(entityExternalId)
        .where(eq(entityExternalId.entityId, kettle.id));
      expect(identifiers).toEqual([{ externalId: "00036000291452" }]);
      const [completed] = await q()
        .select({ input: run.input })
        .from(run)
        .where(eq(run.id, admitted.id));
      expect(JSON.stringify(completed)).not.toContain(ACCOUNT_EMAIL);
      const observations = await q()
        .select({ observed: browserAgentCommand.observation })
        .from(browserAgentCommand)
        .where(eq(browserAgentCommand.runId, admitted.id));
      expect(JSON.stringify(observations)).not.toContain(ACCOUNT_EMAIL);
    },
  );

  it("unblocks the store when a resumed unpaid order proves the login but has no listing", async () => {
    const { grant, itemOrder, next, read, otherProduct, recordPublicResult } =
      await setup(true);
    const waiting = await load(
      await admitProductCaptureResearch(ctx.db, grant),
    );
    const interrupted = await next();
    await reportBrowserCommandResult(ctx.db, grant, interrupted.id, {
      outcome: "failed",
      claimToken: interrupted.claimToken,
      errorCode: "login_required",
      errorMessage: "Synthetic sign-in",
    });
    await recordPublicResult(otherProduct);
    expect(await admitProductCaptureResearch(ctx.db, grant)).toBeNull();
    expect(
      await respondProductCaptureIntervention(
        ctx.db,
        grant,
        waiting.shortcode,
        {
          interventionId: interrupted.id,
          taskId: interrupted.id,
          action: "continue",
        },
        true,
      ),
    ).toMatchObject({ accepted: true });
    const proof = await next();
    await read(proof, {
      origin: SUBDOMAIN,
      text: `Order ${ITEM_ORDER}\nOrder placed ${itemOrder.date}\nAccount email: ${ACCOUNT_EMAIL}\nGrand total $20.00\n${PRODUCT}`,
    });
    expect((await load(proof.runShortcode)).input).toMatchObject({
      recoveryOf: waiting.id,
      loginProvedBy: proof.id,
      result: "unresolved",
    });
    const subsequent = await load(
      await admitProductCaptureResearch(ctx.db, grant),
    );
    expect(subsequent.input).toMatchObject({ productId: otherProduct.id });
  });

  it("holds a conflicting listing model and barcode against a confirmed Product color", async () => {
    const { grant, itemOrder, kettle, next, read } = await setup(true, "Blue");
    await q()
      .insert(externalSource)
      .values({ slug: "gtin", label: "GTIN" })
      .onConflictDoNothing();
    await load(await admitProductCaptureResearch(ctx.db, grant));
    const order = await next();
    const listing = SUBDOMAIN + "/products/kettle";
    await read(order, {
      origin: SUBDOMAIN,
      text: `Order ${ITEM_ORDER}\nOrder placed ${itemOrder.date}\nAccount email: ${ACCOUNT_EMAIL}\nGrand total $20.00\n${PRODUCT}`,
      tables: [
        {
          rows: [
            ["Item", "SKU"],
            [PRODUCT, "KETTLE-2L"],
          ],
        },
      ],
      links: [
        { kind: "product", href: listing, label: PRODUCT, ref: "product" },
      ],
    });
    const item = await next();
    await read(item, {
      kind: "product",
      origin: SUBDOMAIN,
      headings: [PRODUCT],
      text: "Color: Red\nModel: K-2\nSKU: KETTLE-2L\nUPC: 036000291452",
      jsonLdSummary: JSON.stringify({
        "@type": "Product",
        name: PRODUCT,
        color: "Red",
        model: "K-2",
        sku: "KETTLE-2L",
        gtin12: "036000291452",
      }),
    });
    const [current] = await q()
      .select({ color: product.color, model: product.model })
      .from(product)
      .where(eq(product.id, kettle.id));
    expect(current).toEqual({ color: "Blue", model: null });
    expect(
      await q().$count(
        entityExternalId,
        eq(entityExternalId.entityId, kettle.id),
      ),
    ).toBe(0);
  });

  it("cancels a pending Capture visit when the Product changes after admission", async () => {
    const { grant, kettle } = await setup(true);
    const admitted = await load(
      await admitProductCaptureResearch(ctx.db, grant),
    );
    await q()
      .update(product)
      .set({ model: "Member corrected model" })
      .where(eq(product.id, kettle.id));
    expect(
      (await claimNextBrowserCommand(ctx.db, grant, undefined, true, true))
        .command,
    ).toBeNull();
    const [command] = await q()
      .select({
        status: browserAgentCommand.status,
        claimedBy: browserAgentCommand.claimedByGrantId,
      })
      .from(browserAgentCommand)
      .where(eq(browserAgentCommand.runId, admitted.id));
    expect(command).toEqual({ status: "cancelled", claimedBy: null });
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
