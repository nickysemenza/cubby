import { browserAgentCommandClaimResponse } from "@cubby/schemas/browser-companion";
import type { BrowserCommandObservation } from "@cubby/schemas/browser-repair";
import { GTIN_KIND, GTIN_SOURCE } from "@cubby/schemas/external-id";
import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import { coordinatorModelFor } from "@cubby/schemas/import-run-agent";
import { productCaptureInput } from "@cubby/schemas/product-capture-research";
import { importExtractionOutcome } from "@cubby/schemas/purchase-import";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { fromPartial } from "@total-typescript/shoehorn";
import { and, eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import { lockProductResearchTarget } from "~/domains/product/server/repo/product-research-facts";
import {
  PRODUCT_RESEARCH_PREFIX,
  recordProductResearchTurn,
} from "~/domains/product/server/repo/unattended-product-research";
import { authorizePurchaseAgent } from "~/domains/purchase-import/server/repo/purchase-agent-workerd.fixtures";
import { controlRun } from "~/domains/run/server/repo/run-control";
import { insertOperation } from "~/domains/run/server/repo/run-operation";
import { listRunTargetOutcomes } from "~/domains/run/server/repo/run-target";
import { mutateWorkPriority } from "~/domains/work/server/repo/work-priority";
import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import * as runFeature from "~/server/ai/run-feature";
import { setCfEnv } from "~/server/cf-env";
import { user } from "~/server/db/auth.schema";
import {
  browserAgentCommand,
  browserCompanionGrant,
  browserOrderLocator,
} from "~/server/db/browser-companion-schema";
import { withTransaction } from "~/server/db/helpers/core";
import { withMoneyLock } from "~/server/db/money-lock";
import { qualitySnapshot } from "~/server/db/quality-snapshot-schema";
import {
  entityExternalId,
  externalSource,
  expense,
  product,
  run,
  runOperation,
  sourceOrderObservation,
  vendor,
} from "~/server/db/schema";
import { storedEntryFor } from "~/server/generic/data-quality/repo/entry";
import { PINNED_CHROME_EXTENSION_ORIGIN } from "~/server/http/capture-origin";

import { signedInSince } from "../repo/browser-evidence";
import { CAPTURE_PRODUCT_EVIDENCE } from "../repo/product-capture-target";
import { UNATTENDED_REDIRECT_BACKOFF_MS } from "../repo/redirect-backoff";
import { KEY_PREFIX } from "../repo/repair-retry";
import { admitPurchaseGap } from "./admit-purchase-gap";
import {
  ORIGIN,
  pageOf,
  purchaseGapFixture,
} from "./admit-purchase-gap.fixtures";
import {
  claimNextBrowserCommand,
  reportBrowserCommandResult,
} from "./browser-command-lifecycle";
import { startBrowserInvestigateFromGrant } from "./browser-repair";
import {
  BROWSER_GRANT_HEADER,
  BROWSER_INSTANCE_HEADER,
  type ActiveGrant,
} from "./capture-endpoint";
import {
  captureDepsForDatabase,
  createCaptureHandlers,
} from "./capture-routes";
import {
  admitProductCaptureResearch,
  readProductCaptureStatus,
  respondProductCaptureIntervention,
} from "./product-capture-research";
import {
  claimProductResearchHandoff,
  readProductResearchActionAvailability,
  requestProductResearchAction,
  resumeProductResearchHandoff,
} from "./product-capture-research-actions";

const PRODUCT = "Synthetic Trail Kettle";
const OTHER_PRODUCT = "Cast iron skillet";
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
  const {
    household,
    load,
    pay,
    partnerOf,
    q,
    report,
    setRepairWritesSwitch,
    visit,
  } = purchaseGapFixture(ctx);

  beforeEach(() => {
    vi.spyOn(runFeature, "runStructuredFeature").mockResolvedValue({
      action: "browser_follow",
      ref: 0,
    });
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
    vi.restoreAllMocks();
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
    const { grant, home, known, itemOrder, kettle, maker, next, read } =
      await setup();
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
    const model = vi.mocked(runFeature.runStructuredFeature);
    expect(model).not.toHaveBeenCalled();
    const year = itemOrder.date!.slice(0, 4);
    const yearView = HISTORY + "?timeFilter=year-" + year;
    model.mockResolvedValueOnce({ action: "browser_follow", ref: 1 });
    await read(command, {
      kind: "order_list",
      text: `${ACCOUNT_EMAIL}\n${PRODUCT}\n${ITEM_ORDER}`,
      links: [
        { ref: "next", label: "Next", kind: "other", href: NEXT_PAGE },
        {
          ref: "year",
          label: `Orders from ${year}`,
          kind: "other",
          href: yearView,
        },
        {
          ref: "other",
          label: "More results",
          kind: "other",
          href: "https://other.example/history?page=3",
        },
      ],
    });
    expect(model).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        privatePayload: true,
        cache: false,
        collectPayload: false,
      }),
      expect.objectContaining({
        systemPrompts: [expect.stringContaining("Prefer a date or year view")],
      }),
      expect.objectContaining({
        funding: "subscription",
        requestDeadlineMs: expect.any(Number),
      }),
    );
    expect(model.mock.calls[0]![2].requestDeadlineMs).toBeLessThanOrEqual(
      Date.now() + 20_000,
    );
    const request = model.mock.calls[0]![1];
    expect(request.messages).toEqual([
      {
        role: "user",
        content: JSON.stringify({
          reason: "order_not_on_page",
          orderDate: itemOrder.date,
          currentView: {},
          visitedViews: [{}],
          steps: [
            { action: "browser_follow", ref: 0, view: { page: "2" } },
            {
              action: "browser_follow",
              ref: 1,
              view: { timefilter: "year-" + year },
            },
          ],
        }),
      },
    ]);
    command = await next();
    expect(command).toMatchObject({ url: yearView, kind: "follow" });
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
    expect(model).toHaveBeenCalledTimes(1);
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

  async function markChromeConnected(grantId: string) {
    await q()
      .update(browserCompanionGrant)
      .set({ extensionVersion: "27.1.1", lastSeenAt: new Date() })
      .where(eq(browserCompanionGrant.id, grantId));
  }

  async function chromeHandoffEndpoints(grant: ActiveGrant) {
    const [device] = await q()
      .select({ id: browserCompanionGrant.installationId })
      .from(browserCompanionGrant)
      .where(eq(browserCompanionGrant.id, grant.grantId));
    const installationId = device?.id;
    if (!installationId)
      throw new Error("Missing synthetic Chrome installation");
    const handlers = createCaptureHandlers(
      captureDepsForDatabase(
        ctx.db,
        {},
        {
          authenticateSession: async () => ({ userId: grant.member.userId }),
        },
      ),
    );
    const request = (path: string, body: object) =>
      new Request(`https://cubby.example/api/capture/${path}`, {
        method: "POST",
        headers: {
          origin: PINNED_CHROME_EXTENSION_ORIGIN,
          [BROWSER_GRANT_HEADER]: grant.grantId,
          [BROWSER_INSTANCE_HEADER]: installationId,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      });
    return {
      async resume(id: string, url: string) {
        const response = await handlers.researchHandoffResume.POST({
          request: request(`research-handoffs/${id}/resume`, { url }),
          params: { id },
        });
        expect(response.status).toBe(200);
        return response.json();
      },
      async interactivePoll(allowAdmission = true) {
        const response = await handlers.commandsNext.POST({
          request: request("commands/next", {
            ...(allowAdmission && { researchHandoff: true }),
            productResearch: true,
            skipImages: true,
          }),
          params: {},
        });
        expect(response.status).toBe(200);
        return browserAgentCommandClaimResponse.parse(await response.json());
      },
    };
  }

  it.each(["browser proof", "explicit recheck"])(
    "binds a sign-in handoff to its member, device and proof scope through %s",
    async (mode) => {
      const { home, grant, next } = await setup();
      await markChromeConnected(grant.grantId);
      const chrome = await chromeHandoffEndpoints(grant);
      const runId = parseShortcodeFor(
        "run",
        (await load(await admitProductCaptureResearch(ctx.db, grant)))
          .shortcode,
      );
      const command = await next();
      await reportBrowserCommandResult(ctx.db, grant, command.id, {
        outcome: "failed",
        claimToken: command.claimToken,
        errorCode: "login_required",
        errorMessage: "Synthetic sign-in",
      });
      const action = {
        runId,
        action: "open_store",
        deviceId: grant.grantId,
      } as const;
      const allowed = (
        await readProductResearchActionAvailability(ctx.db, grant.member, [
          runId,
        ])
      ).get(runId);
      expect(allowed).toMatchObject({
        handoff: { host: new URL(ORIGIN).hostname, deviceId: grant.grantId },
        actions: [{ id: "open_store", runId }],
      });
      expect(allowed?.handoff).not.toHaveProperty("openUrl");
      const partner = await partnerOf(home);
      expect(
        await requestProductResearchAction(
          ctx.db,
          partner.primary.member,
          action,
        ),
      ).toEqual({ accepted: false });
      const otherDevice = { ...grant, grantId: crypto.randomUUID() };
      expect(
        await requestProductResearchAction(ctx.db, grant.member, {
          ...action,
          deviceId: otherDevice.grantId,
        }),
      ).toEqual({ accepted: false });
      expect(
        await requestProductResearchAction(ctx.db, grant.member, action),
      ).toEqual({ accepted: true });
      expect(
        await requestProductResearchAction(ctx.db, grant.member, action),
      ).toEqual({ accepted: false });
      expect(await claimProductResearchHandoff(ctx.db, otherDevice)).toBeNull();
      const claimedAt = new Date();
      const firstHandoff = await claimProductResearchHandoff(
        ctx.db,
        grant,
        claimedAt,
      );
      expect(firstHandoff).toMatchObject({
        openUrl: HISTORY,
        allowedProofUrls: expect.arrayContaining([HISTORY]),
      });
      if (!firstHandoff) throw new Error("Missing synthetic Chrome handoff");
      expect(await claimProductResearchHandoff(ctx.db, grant)).toBeNull();
      expect(
        await requestProductResearchAction(ctx.db, grant.member, action),
      ).toEqual({ accepted: true });
      const handoff = await claimProductResearchHandoff(ctx.db, grant);
      if (!handoff) throw new Error("Missing reopened Chrome handoff");
      expect(handoff.id).not.toBe(firstHandoff.id);
      expect(await chrome.resume(firstHandoff.id, HISTORY)).toEqual({
        accepted: false,
      });
      const proofAt = new Date(Date.now() + 10);
      expect(
        await resumeProductResearchHandoff(
          ctx.db,
          { ...partner.primary, unattended: true },
          handoff.id,
          HISTORY,
          proofAt,
        ),
      ).toEqual({ accepted: false });
      expect(
        await resumeProductResearchHandoff(
          ctx.db,
          otherDevice,
          handoff.id,
          HISTORY,
          proofAt,
        ),
      ).toEqual({ accepted: false });
      expect(
        await resumeProductResearchHandoff(
          ctx.db,
          grant,
          handoff.id,
          HISTORY + "?page=2",
          proofAt,
        ),
      ).toEqual({ accepted: false });
      expect(
        await resumeProductResearchHandoff(
          ctx.db,
          grant,
          handoff.id,
          HISTORY,
          new Date(proofAt.getTime() + 16 * 60_000),
        ),
      ).toEqual({ accepted: false });
      expect(
        (
          await readProductResearchActionAvailability(ctx.db, grant.member, [
            runId,
          ])
        ).get(runId)?.actions,
      ).toEqual([
        { id: "open_store", label: "Open store in Chrome", runId },
        { id: "retry", label: "Check access again", runId },
      ]);
      const response =
        mode === "browser proof"
          ? await chrome.resume(handoff.id, HISTORY)
          : await requestProductResearchAction(
              ctx.db,
              grant.member,
              { runId, action: "retry" },
              proofAt,
            );
      expect(response).toEqual({ accepted: true });
      expect(
        await resumeProductResearchHandoff(
          ctx.db,
          grant,
          handoff.id,
          HISTORY,
          proofAt,
        ),
      ).toEqual({ accepted: false });
      const { command: proof } = await chrome.interactivePoll(
        mode === "explicit recheck",
      );
      if (!proof)
        throw new Error("Interactive poll did not deliver account proof");
      expect(proof.url).toBe(pageOf(KNOWN_ORDER));
      expect(
        productCaptureInput.parse((await load(proof.runShortcode)).input)
          .loginProvedBy,
      ).toBeUndefined();
    },
  );

  async function stopAtRedirect(origin: string) {
    const { grant, next, known, read, otherProduct, recordPublicResult } =
      await setup();
    await markChromeConnected(grant.grantId);
    const runId = parseShortcodeFor(
      "run",
      (await load(await admitProductCaptureResearch(ctx.db, grant))).shortcode,
    );
    const command = await next();
    expect(command.url).toBe(pageOf(KNOWN_ORDER));
    await reportBrowserCommandResult(ctx.db, grant, command.id, {
      outcome: "failed",
      claimToken: command.claimToken,
      errorCode: "host_changed",
      errorMessage: "Synthetic redirect",
      redirectOrigin: origin,
    });
    const action = {
      runId,
      action: "approve_site",
      deviceId: grant.grantId,
    } as const;
    const allowed = (
      await readProductResearchActionAvailability(ctx.db, grant.member, [runId])
    ).get(runId);
    return {
      grant,
      next,
      runId,
      command,
      action,
      allowed,
      known,
      read,
      otherProduct,
      recordPublicResult,
    };
  }

  it("does not offer approval across unrelated stores", async () => {
    const { grant, runId, action, allowed } = await stopAtRedirect(
      "https://unrelated.example",
    );
    expect(allowed).toBeUndefined();
    expect((await load(runId)).input).not.toHaveProperty("redirectOrigin");
    expect(
      await requestProductResearchAction(ctx.db, grant.member, action),
    ).toEqual({ accepted: false });
  });

  it.each(["original", "recheck"])(
    "does not remember an unproved alias on %s",
    async (mode) => {
      const { grant, action, next, command, runId } =
        await stopAtRedirect(SUBDOMAIN);
      expect(
        await requestProductResearchAction(ctx.db, grant.member, action),
      ).toEqual({ accepted: true });
      const now = new Date();
      const handoff = await claimProductResearchHandoff(ctx.db, grant, now);
      if (!handoff) throw new Error("Missing handoff");
      const later = new Date(now.getTime() + 10);
      const result =
        mode === "original"
          ? await resumeProductResearchHandoff(
              ctx.db,
              grant,
              handoff.id,
              HISTORY,
              later,
            )
          : await requestProductResearchAction(
              ctx.db,
              grant.member,
              { runId, action: "retry" },
              later,
            );
      expect(result.accepted).toBe(true);
      expect(
        productCaptureInput.parse((await load(runId)).input).handoff
          ?.approvedOrigin,
      ).toBeUndefined();
      if (mode === "recheck")
        await admitProductCaptureResearch(ctx.db, grant, later);
      const retry = await next();
      expect(retry.url).toBe(command.url);
      await reportBrowserCommandResult(ctx.db, grant, retry.id, {
        outcome: "failed",
        claimToken: retry.claimToken,
        errorCode: "host_changed",
        errorMessage: "Synthetic repeat redirect",
        redirectOrigin: SUBDOMAIN,
      });
      const retryId = parseShortcodeFor("run", retry.runShortcode);
      const available = await readProductResearchActionAvailability(
        ctx.db,
        grant.member,
        [retryId],
      );
      expect(available.get(retryId)?.actions[0]?.id).toBe("approve_site");
      expect(
        await requestProductResearchAction(ctx.db, grant.member, {
          ...action,
          runId: retryId,
        }),
      ).toEqual({ accepted: true });
    },
  );

  it("offers approval for a verified same-store origin and keeps the requested path", async () => {
    const {
      grant,
      next,
      runId,
      command,
      action,
      allowed,
      known,
      read,
      otherProduct,
      recordPublicResult,
    } = await stopAtRedirect(SUBDOMAIN);
    expect((await load(runId)).input).toMatchObject({
      result: "unresolved",
      redirectOrigin: SUBDOMAIN,
    });
    expect(allowed?.actions).toEqual([
      { id: "approve_site", label: "Approve and open site", runId },
    ]);
    expect(
      await requestProductResearchAction(ctx.db, grant.member, action),
    ).toEqual({ accepted: true });
    const claimedAt = new Date();
    const handoff = await claimProductResearchHandoff(ctx.db, grant, claimedAt);
    if (!handoff) throw new Error("Missing approval handoff");
    expect(handoff).toMatchObject({
      openUrl: SUBDOMAIN + "/history",
      allowedProofUrls: expect.arrayContaining([
        HISTORY,
        SUBDOMAIN + "/history",
      ]),
    });
    expect(
      await resumeProductResearchHandoff(
        ctx.db,
        grant,
        handoff.id,
        SUBDOMAIN + "/history",
        new Date(claimedAt.getTime() + 10),
      ),
    ).toEqual({ accepted: true });
    const proof = await next();
    const mappedOrder = SUBDOMAIN + new URL(command.url).pathname;
    expect(proof.url).toBe(mappedOrder);
    await read(proof, {
      origin: SUBDOMAIN,
      text: orderProof(KNOWN_ORDER, known.date!),
    });
    const history = await next();
    expect(history.url).toBe(SUBDOMAIN + "/history");
    await read(history, { origin: SUBDOMAIN, kind: "order_list" });
    await recordPublicResult(otherProduct);
    expect(await admitProductCaptureResearch(ctx.db, grant)).toBeTruthy();
    expect((await next()).url).toBe(mappedOrder);
    expect(
      await requestProductResearchAction(ctx.db, grant.member, action),
    ).toEqual({ accepted: false });
  });

  it.each([
    ["denied_domain", "Chrome blocked a restricted page."],
    [
      "origin_not_approved",
      "Chrome does not have permission to read the store site.",
    ],
  ] as const)(
    "offers one authorized retry for %s",
    async (errorCode, detail) => {
      const { grant, next } = await setup();
      await markChromeConnected(grant.grantId);
      const runId = parseShortcodeFor(
        "run",
        (await load(await admitProductCaptureResearch(ctx.db, grant)))
          .shortcode,
      );
      const command = await next();
      await reportBrowserCommandResult(ctx.db, grant, command.id, {
        outcome: "failed",
        claimToken: command.claimToken,
        errorCode,
        errorMessage: "Synthetic browser restriction",
      });
      const stopped = await load(runId);
      expect(stopped).toMatchObject({
        input: { result: "unresolved" },
        dispatchError: detail,
      });
      expect(
        (await readProductCaptureStatus(ctx.db, grant, runId))
          ?.pendingIntervention,
      ).toBeNull();
      const availability = (
        await readProductResearchActionAvailability(ctx.db, grant.member, [
          runId,
        ])
      ).get(runId);
      expect(availability).toEqual({
        handoff: null,
        actions: [{ id: "retry", label: "Retry store research", runId }],
      });
      expect(
        await requestProductResearchAction(ctx.db, grant.member, {
          runId,
          action: "retry",
        }),
      ).toEqual({ accepted: true });
      expect(
        await requestProductResearchAction(ctx.db, grant.member, {
          runId,
          action: "retry",
        }),
      ).toEqual({ accepted: false });
      const chrome = await chromeHandoffEndpoints(grant);
      const { command: retried } = await chrome.interactivePoll();
      if (!retried) throw new Error("Interactive poll did not deliver retry");
      expect(retried.url).toBe(command.url);
      expect((await load(retried.runShortcode)).input).toMatchObject({
        retryOf: stopped.id,
      });
    },
  );

  it("issues one pending handoff across different Product rows at the same account", async () => {
    const { grant, otherProduct, recordPublicResult } = await setup();
    await markChromeConnected(grant.grantId);
    const stop = async (origin: string, at = new Date()) => {
      const waiting = await load(
        await admitProductCaptureResearch(ctx.db, grant, at),
      );
      const command = (
        await claimNextBrowserCommand(ctx.db, grant, at, true, true)
      ).command;
      if (!command) throw new Error("Expected product capture command");
      await reportBrowserCommandResult(
        ctx.db,
        grant,
        command.id,
        {
          outcome: "failed",
          claimToken: command.claimToken,
          errorCode: "host_changed",
          errorMessage: "Synthetic redirect",
          redirectOrigin: origin,
        },
        at,
      );
      return parseShortcodeFor("run", waiting.shortcode);
    };
    const now = new Date();
    const firstAt = new Date(
      now.getTime() - UNATTENDED_REDIRECT_BACKOFF_MS - 60_000,
    );
    const one = await stop(SUBDOMAIN, firstAt);
    await recordPublicResult(otherProduct);
    const two = await stop("https://accounts.store.example", now);
    const act = (runId: typeof one) =>
      requestProductResearchAction(ctx.db, grant.member, {
        runId,
        action: "approve_site",
        deviceId: grant.grantId,
      });
    const responses = await Promise.all([act(one), act(two)]);
    expect(responses.filter(({ accepted }) => accepted)).toHaveLength(1);
    const held = responses[0]?.accepted ? two : one;
    expect(
      (
        await readProductResearchActionAvailability(ctx.db, grant.member, [
          held,
        ])
      ).has(held),
    ).toBe(false);
    expect(await claimProductResearchHandoff(ctx.db, grant)).not.toBeNull();
    expect(await claimProductResearchHandoff(ctx.db, grant)).toBeNull();
  });

  it("retries a timed-out sign-in continuation using the original store stop once", async () => {
    const { grant, next } = await setup();
    const stopped = await load(
      await admitProductCaptureResearch(ctx.db, grant),
    );
    const first = await next();
    await reportBrowserCommandResult(ctx.db, grant, first.id, {
      outcome: "failed",
      claimToken: first.claimToken,
      errorCode: "login_required",
      errorMessage: "Synthetic sign-in",
    });
    expect(
      await respondProductCaptureIntervention(
        ctx.db,
        grant,
        stopped.shortcode,
        {
          action: "continue",
          interventionId: first.id,
          taskId: first.id,
        },
        true,
      ),
    ).toMatchObject({ accepted: true });

    const second = await next();
    const continuation = await load(second.runShortcode);
    await reportBrowserCommandResult(ctx.db, grant, second.id, {
      outcome: "failed",
      claimToken: second.claimToken,
      errorCode: "timeout",
      errorMessage: "Synthetic timeout before observing sign-in",
    });
    expect(await admitProductCaptureResearch(ctx.db, grant)).toBeNull();

    const due = new Date(Date.now() + 6 * 60_000);
    const starts = await Promise.all([
      admitProductCaptureResearch(ctx.db, grant, due),
      admitProductCaptureResearch(ctx.db, grant, due),
    ]);
    const [retryCode] = starts.filter(Boolean);
    expect(starts.filter(Boolean)).toHaveLength(1);
    if (!retryCode) throw new Error("Expected a continuation retry");
    const retry = await load(retryCode);
    expect(retry.input).toMatchObject({
      recoveryOf: stopped.id,
      retryOf: continuation.id,
      binding: productCaptureInput.parse(continuation.input).binding,
      evidenceKey: productCaptureInput.parse(continuation.input).evidenceKey,
    });
    const { command } = await claimNextBrowserCommand(
      ctx.db,
      grant,
      due,
      true,
      true,
    );
    if (!command) throw new Error("Expected a fresh browser lease");
    expect(command.url).toBe(second.url);
    await reportBrowserCommandResult(
      ctx.db,
      grant,
      command.id,
      {
        outcome: "failed",
        claimToken: command.claimToken,
        errorCode: "timeout",
        errorMessage: "Synthetic second timeout",
      },
      due,
    );
    expect(
      await admitProductCaptureResearch(
        ctx.db,
        grant,
        new Date(due.getTime() + 6 * 60_000),
      ),
    ).toBeNull();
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
          redirectOrigin: "https://unrelated.example",
        });
      } else if (path === "missing direct page") {
        await read(command, {
          kind: "page",
          origin: SUBDOMAIN,
          title: "Page not found",
          text: "Page not found",
        });
      }
      expect(
        (await load(parseShortcodeFor("run", admitted.shortcode))).input,
      ).not.toHaveProperty("observedRedirectOrigin");
      const history = path === "redirect" ? command : await next();
      expect(runFeature.runStructuredFeature).not.toHaveBeenCalled();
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
    await markChromeConnected(grant.grantId);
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
      await requestProductResearchAction(ctx.db, grant.member, {
        runId: parseShortcodeFor("run", waiting.shortcode),
        action: "open_store",
        deviceId: grant.grantId,
      }),
    ).toEqual({ accepted: true });
    const claimedAt = new Date();
    const handoff = await claimProductResearchHandoff(ctx.db, grant, claimedAt);
    if (!handoff) throw new Error("Missing synthetic Chrome handoff");
    expect(
      await resumeProductResearchHandoff(
        ctx.db,
        grant,
        handoff.id,
        handoff.openUrl,
        new Date(claimedAt.getTime() + 10),
      ),
    ).toEqual({ accepted: true });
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

  it("counts the redirected history page before following another view", async () => {
    const { grant, next, read } = await setup(true);
    const admitted = await load(
      await admitProductCaptureResearch(ctx.db, grant),
    );
    const yearView = TEMPLATE_HISTORY + "?offset=20";
    await read(await next(), {
      kind: "order_list",
      origin: SUBDOMAIN,
      finalUrl: TEMPLATE_HISTORY,
      links: [{ ref: "older", label: "Older", kind: "other", href: yearView }],
    });
    expect(await next()).toMatchObject({ url: yearView, kind: "follow" });
    expect(
      (await load(parseShortcodeFor("run", admitted.shortcode))).input,
    ).toMatchObject({
      visitedHistory: [TEMPLATE_HISTORY, yearView],
    });
  });

  it("holds a failed Pi request for one bounded retry after a provider outage", async () => {
    const { grant, known, next, read } = await setup();
    const admitted = await load(
      await admitProductCaptureResearch(ctx.db, grant),
    );
    await read(await next(), { text: orderProof(KNOWN_ORDER, known.date!) });
    const history = await next();
    const model = vi.mocked(runFeature.runStructuredFeature);
    model.mockRejectedValueOnce(new Error(`503: ${ACCOUNT_EMAIL}`));
    await expect(
      read(history, {
        kind: "order_list",
        links: [{ ref: "next", label: "Next", kind: "other", href: NEXT_PAGE }],
      }),
    ).resolves.toEqual({ accepted: true, status: "failed" });

    const stopped = await load(parseShortcodeFor("run", admitted.shortcode));
    expect(stopped.input).toMatchObject({ result: "timeout" });
    expect(stopped.dispatchError).not.toContain(ACCOUNT_EMAIL);
    const commands = await q()
      .select({
        status: browserAgentCommand.status,
        url: browserAgentCommand.url,
      })
      .from(browserAgentCommand)
      .where(eq(browserAgentCommand.runId, admitted.id));
    expect(commands).toHaveLength(2);
    expect(commands).toContainEqual({ url: HISTORY, status: "failed" });
    const due = new Date(Date.now() + 6 * 60_000);
    const retry = await load(
      await admitProductCaptureResearch(ctx.db, grant, due),
    );
    expect(retry.input).toMatchObject({ retryOf: admitted.id });
  });

  it.each(["out-of-scope step", "revoked consent", "member Stop"] as const)(
    "does not queue a second page after a Pi decision with %s",
    async (condition) => {
      const { grant, known, next, read } = await setup();
      const admitted = await load(
        await admitProductCaptureResearch(ctx.db, grant),
      );
      await read(await next(), { text: orderProof(KNOWN_ORDER, known.date!) });
      const history = await next();
      const observation = {
        kind: "order_list" as const,
        links: [
          {
            ref: "next",
            label: "Next",
            kind: "other" as const,
            href: NEXT_PAGE,
          },
        ],
      };
      const model = vi.mocked(runFeature.runStructuredFeature);
      let duplicate: Awaited<ReturnType<typeof read>> | undefined;
      let stopped: Awaited<ReturnType<typeof controlRun>> | undefined;
      model.mockImplementationOnce(async () => {
        // The browser lease is now reserved for the decision. Retrying the
        // original report cannot initiate another model call or browser step.
        duplicate = await read(history, observation);
        if (condition === "revoked consent")
          await setRepairWritesSwitch(ctx.db, {
            enabled: true,
            unattended: false,
          });
        if (condition === "member Stop")
          stopped = await controlRun(ctx.db, ctx.actor, {
            action: "cancel",
            runPublicId: admitted.shortcode,
          });
        return {
          action: "browser_follow",
          ref: condition === "out-of-scope step" ? 999 : 0,
        };
      });
      const outcome =
        condition === "out-of-scope step"
          ? { accepted: true, status: "failed" }
          : { accepted: false, status: "cancelled" };
      expect(await read(history, observation)).toEqual(outcome);
      expect(duplicate).toEqual({ accepted: false, status: "claimed" });
      expect(stopped?.status).toBe(
        condition === "member Stop" ? "cancelled" : undefined,
      );
      expect(model).toHaveBeenCalledTimes(1);
      const commands = await q()
        .select({ url: browserAgentCommand.url })
        .from(browserAgentCommand)
        .where(eq(browserAgentCommand.runId, admitted.id));
      expect(commands.map(({ url }) => url)).not.toContain(NEXT_PAGE);
      expect(commands).toHaveLength(2);
    },
  );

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

  it("gives a due Capture retry precedence over new public research through the hook", async () => {
    const { grant, publicRun, next } = await setup();
    await authorizePurchaseAgent(ctx.db, grant.member.userId);
    const initial = await load(
      await admitProductCaptureResearch(ctx.db, grant),
    );
    const command = await next();
    await reportBrowserCommandResult(ctx.db, grant, command.id, {
      outcome: "failed",
      claimToken: command.claimToken,
      errorCode: "timeout",
      errorMessage: "Synthetic timeout",
    });
    await q()
      .update(run)
      .set({
        endedAt: new Date(Date.now() - 6 * 60_000),
      })
      .where(eq(run.id, initial.id));

    await captureDepsForDatabase(ctx.db).admitPurchaseGap?.(grant, true);
    const fresh = (
      await q().select().from(run).where(eq(run.trigger, "scheduled"))
    ).filter(({ id }) => id !== publicRun.id && id !== initial.id);
    expect(fresh).toHaveLength(1);
    expect(productCaptureInput.parse(fresh[0]?.input)).toMatchObject({
      retryOf: initial.id,
    });
    await markChromeConnected(grant.grantId);
    const retry = await next();
    await reportBrowserCommandResult(ctx.db, grant, retry.id, {
      outcome: "failed",
      claimToken: retry.claimToken,
      errorCode: "login_required",
      errorMessage: "Sign in",
    });
    const retryId = parseShortcodeFor("run", retry.runShortcode);
    const available = await readProductResearchActionAvailability(
      ctx.db,
      grant.member,
      [retryId],
    );
    expect(available.get(retryId)?.actions[0]?.id).toBe("open_store");
  });

  it.each(["recent", "backlog"] as const)(
    "gives public research three turns, then serves reserved %s Capture work ahead of a move up",
    async (age) => {
      const { grant, kettle, publicRun, item, itemOrder, otherProduct } =
        await setup(true);
      await q()
        .delete(runOperation)
        .where(eq(runOperation.runId, publicRun.id));
      await q().delete(run).where(eq(run.id, publicRun.id));
      await q()
        .update(product)
        .set({
          name: "Canvas Tote Printed With Jamie Example",
          kind: "durable",
        })
        .where(eq(product.id, kettle.id));
      if (age === "backlog") {
        await q()
          .update(expense)
          .set({
            createdAt: new Date(Date.now() - 30 * 24 * 60 * 60_000),
          })
          .where(eq(expense.id, item.id));
      }
      await q()
        .insert(qualitySnapshot)
        .values({
          entityId: kettle.id,
          kind: "product",
          rulesVersion: storedEntryFor("product").rulesVersion,
          checks: { product_category: "gap" },
        });
      await authorizePurchaseAgent(ctx.db, grant.member.userId);
      const recent = new Set<string>([otherProduct.id]);
      for (let index = 0; index < 3; index++) {
        const target = await insert(ctx.db, "product", { name: PRODUCT });
        recent.add(target.id);
        await insert(ctx.db, "expense", {
          productId: target.id,
          purchaseId: itemOrder.id,
          name: PRODUCT,
          date: itemOrder.date,
          lineKind: "principal",
          lineBasis: "item_line",
          costType: "tools",
          trade: "other",
        });
      }

      const { admitPurchaseGap } = captureDepsForDatabase(ctx.db);
      const admitted = new Set<string>();
      const nextStart = async () => {
        await admitPurchaseGap?.(grant, true);
        const starts = (
          await q().select().from(run).where(eq(run.trigger, "scheduled"))
        ).filter(({ id }) => !admitted.has(id));
        expect(starts).toHaveLength(1);
        const [started] = starts;
        if (!started) throw new Error("Expected one admission");
        admitted.add(started.id);
        return started;
      };
      for (let index = 0; index < 3; index++) {
        const started = await nextStart();
        expect(started.clientKey?.startsWith(PRODUCT_RESEARCH_PREFIX)).toBe(
          true,
        );
        const { productId } = started.input as { productId: string };
        expect(recent.has(productId)).toBe(true);
        recent.delete(productId);
        await q()
          .update(run)
          .set({
            status: "completed",
            createdAt: new Date(Date.now() - 60 * 60_000),
          })
          .where(eq(run.id, started.id));
      }
      expect(recent.size).toBe(1);
      const [remainingId] = recent;
      const [remaining] = await q()
        .select({ shortcode: product.shortcode })
        .from(product)
        .where(eq(product.id, parseEntityId("product", remainingId)));
      if (!remaining) throw new Error("Expected one more public Product");
      await mutateWorkPriority(ctx.db, ctx.actor, grant.member.ledgerPartyId, {
        id: parseShortcodeFor("product", remaining.shortcode),
        check: "product_category",
        intent: "boost",
        reason: "Synthetic priority",
        revision: null,
      });
      const reserved = await nextStart();
      expect(productCaptureInput.parse(reserved.input)).toMatchObject({
        publicRunId: null,
        productId: kettle.id,
        binding: { purchaseId: itemOrder.id },
      });
    },
  );

  it("serves moved-up purchase repair before ordinary public-result Capture when the reserved turn is unused", async () => {
    const { grant, home } = await setup();
    const order = await home.order("SYN-MOVED-UP-REPAIR");
    await pay(home, order);
    await mutateWorkPriority(ctx.db, ctx.actor, home.party.id, {
      id: parseShortcodeFor("purchase", order.shortcode),
      check: "purchase_itemization",
      intent: "boost",
      reason: "Synthetic priority",
      revision: null,
    });
    for (let index = 0; index < 3; index++)
      await recordProductResearchTurn(ctx.db, grant.member, "capture", true);

    await captureDepsForDatabase(ctx.db).admitPurchaseGap?.(grant, true);

    const starts = await q()
      .select({ clientKey: run.clientKey, input: run.input })
      .from(run)
      .where(and(eq(run.trigger, "scheduled"), eq(run.status, "running")));
    expect(starts).toHaveLength(1);
    expect(starts[0]?.clientKey?.startsWith(KEY_PREFIX)).toBe(true);
    expect(starts[0]?.input).toMatchObject({
      purchaseShortcode: order.shortcode,
    });
  });

  it("serves reserved order-only Capture after three browser purchase repairs", async () => {
    const { grant, home, kettle, publicRun, itemOrder } = await setup(true);
    await q().delete(runOperation).where(eq(runOperation.runId, publicRun.id));
    await q().delete(run).where(eq(run.id, publicRun.id));
    await q()
      .update(product)
      .set({ name: "Canvas Tote Printed With Jamie Example" })
      .where(eq(product.id, kettle.id));
    for (let index = 0; index < 4; index++)
      await home.order(`SYN-PENDING-REPAIR-${index}`);
    await home.payAll();

    const { admitPurchaseGap } = captureDepsForDatabase(ctx.db);
    const nextStart = async () => {
      await admitPurchaseGap?.(grant, true);
      const started = await q()
        .select()
        .from(run)
        .where(and(eq(run.trigger, "scheduled"), eq(run.status, "running")));
      expect(started).toHaveLength(1);
      const [first] = started;
      if (!first) throw new Error("Expected one admission");
      return first;
    };

    for (let index = 0; index < 3; index++) {
      const repair = await nextStart();
      expect(repair.clientKey?.startsWith(KEY_PREFIX)).toBe(true);
      await q()
        .update(run)
        .set({ status: "completed", endedAt: new Date() })
        .where(eq(run.id, repair.id));
    }

    const reserved = await nextStart();
    expect(reserved.clientKey?.startsWith(KEY_PREFIX)).toBe(false);
    expect(productCaptureInput.parse(reserved.input)).toMatchObject({
      publicRunId: null,
      productId: kettle.id,
      binding: { purchaseId: itemOrder.id },
    });
  });

  it("checks the authorized order with a local GTIN and no public query or listing", async () => {
    const { grant, kettle, publicRun, home, itemOrder, next } =
      await setup(true);
    await q().delete(runOperation).where(eq(runOperation.runId, publicRun.id));
    await q().delete(run).where(eq(run.id, publicRun.id));
    await q()
      .update(product)
      .set({ name: "Canvas Tote Printed With Jamie Example" })
      .where(eq(product.id, kettle.id));
    await q()
      .insert(externalSource)
      .values({ slug: "gtin", label: "GTIN" })
      .onConflictDoNothing();
    await q().insert(entityExternalId).values({
      entityId: kettle.id,
      entityKind: "product",
      kind: GTIN_KIND,
      source: GTIN_SOURCE,
      externalId: "00036000291452",
      isPrimary: true,
    });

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
    expect(admitted.input).toMatchObject({
      publicRunId: null,
      productId: kettle.id,
      binding: { purchaseId: itemOrder.id },
    });
    expect(await q().$count(run, eq(run.purpose, "purchase_repair"))).toBe(0);
    const command = await next();
    expect(command.url).toBe(TEMPLATE_HISTORY + "/" + ITEM_ORDER);
    expect(command.storeName).toBe(home.vendor.name);
    expect(command.target).toMatchObject({
      label: `${home.vendor.name} · Canvas Tote Printed With Jamie Example`,
    });
    expect(command.url).not.toContain("Jamie Example");
    expect(JSON.stringify(command)).not.toContain("00036000291452");
  });

  it.each(["Product revision", "accepted line"] as const)(
    "skips an exhausted order-only binding before locking until its %s changes",
    async (changed) => {
      const {
        grant,
        kettle,
        publicRun,
        home,
        known,
        itemOrder,
        next,
        read,
        loginProof,
      } = await setup(true);
      await q()
        .delete(runOperation)
        .where(eq(runOperation.runId, publicRun.id));
      await q().delete(run).where(eq(run.id, publicRun.id));
      await q()
        .update(product)
        .set({ name: "Canvas Tote Printed With Jamie Example" })
        .where(eq(product.id, kettle.id));

      const initial = await load(
        await admitProductCaptureResearch(ctx.db, grant),
      );
      const order = await next();
      await read(order, {
        origin: SUBDOMAIN,
        text: `Order ${ITEM_ORDER}
Order placed ${itemOrder.date}
Account email: ${ACCOUNT_EMAIL}
Grand total $20.00
${PRODUCT}`,
      });
      const finished = productCaptureInput.parse(
        (await load(order.runShortcode)).input,
      );
      expect(finished).toMatchObject({
        publicRunId: null,
        result: "unresolved",
      });
      expect(finished).not.toHaveProperty("knownOrder");

      const moneyLock = vi.spyOn(
        await import("~/server/db/money-lock"),
        "withMoneyLock",
      );
      expect(await admitProductCaptureResearch(ctx.db, grant)).toBeNull();
      expect.soft(moneyLock).not.toHaveBeenCalled();

      await pay(home, known);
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
      await loginProof();
      moneyLock.mockClear();
      expect.soft(await admitProductCaptureResearch(ctx.db, grant)).toBeNull();
      expect.soft(moneyLock).not.toHaveBeenCalled();

      const saved = productCaptureInput.parse(initial.input);
      if (changed === "Product revision") {
        await q()
          .update(product)
          .set({ color: "Blue" })
          .where(eq(product.id, kettle.id));
      } else {
        await q()
          .update(sourceOrderObservation)
          .set({
            checksum: await sha256Hex("updated synthetic receipt"),
          })
          .where(
            sql`${sourceOrderObservation.id} = ${saved.binding.observationId}`,
          );
      }
      const refreshed = productCaptureInput.parse(
        (await load(await admitProductCaptureResearch(ctx.db, grant))).input,
      );
      expect(refreshed).toMatchObject({
        publicRunId: null,
        knownOrder: { purchaseId: known.id },
      });
      expect(refreshed.revision === saved.revision).toBe(
        changed === "accepted line",
      );
      expect(refreshed.evidenceKey === saved.evidenceKey).toBe(
        changed === "Product revision",
      );
    },
  );

  it.each(["public result", "accepted line", "fresh login proof"] as const)(
    "skips an unchanged stale Capture attempt before locking with %s",
    async (scenario) => {
      const orderOnly = scenario !== "public result";
      const { grant, kettle, publicRun, home, known, next, loginProof } =
        await setup(orderOnly);
      if (orderOnly) {
        await q()
          .delete(runOperation)
          .where(eq(runOperation.runId, publicRun.id));
        await q().delete(run).where(eq(run.id, publicRun.id));
        await q()
          .update(product)
          .set({ name: "Canvas Tote Printed With Jamie Example" })
          .where(eq(product.id, kettle.id));
      }
      const initial = await load(
        await admitProductCaptureResearch(ctx.db, grant),
      );
      const command = await next();
      await setRepairWritesSwitch(ctx.db, { enabled: true, unattended: false });
      expect(
        await reportBrowserCommandResult(ctx.db, grant, command.id, {
          outcome: "failed",
          claimToken: command.claimToken,
          errorCode: "timeout",
          errorMessage: "Synthetic page interrupted",
        }),
      ).toEqual({ accepted: false, status: "cancelled" });
      const stale = productCaptureInput.parse(
        (await load(command.runShortcode)).input,
      );
      expect(stale).toMatchObject({
        publicRunId: orderOnly ? null : publicRun.id,
        result: "stale_source",
      });
      await setRepairWritesSwitch(ctx.db, { enabled: true, unattended: true });

      const moneyLock = vi.spyOn(
        await import("~/server/db/money-lock"),
        "withMoneyLock",
      );
      expect(await admitProductCaptureResearch(ctx.db, grant)).toBeNull();
      expect.soft(moneyLock).not.toHaveBeenCalled();
      expect(await admitProductCaptureResearch(ctx.db, grant)).toBeNull();
      expect.soft(moneyLock).not.toHaveBeenCalled();

      if (scenario === "public result") return;
      if (scenario === "accepted line") {
        await q()
          .update(sourceOrderObservation)
          .set({
            checksum: await sha256Hex("corrected synthetic order evidence"),
          })
          .where(
            sql`${sourceOrderObservation.id} = ${stale.binding.observationId}`,
          );
      } else {
        await pay(home, known);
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
        await loginProof();
      }

      const refreshed = await load(
        await admitProductCaptureResearch(ctx.db, grant),
      );
      expect(refreshed.clientKey).not.toBe(initial.clientKey);
      const retried = productCaptureInput.parse(refreshed.input);
      expect(retried.revision).toBe(stale.revision);
      expect(retried.evidenceKey === stale.evidenceKey).toBe(
        scenario === "fresh login proof",
      );
      expect(retried.knownOrder?.purchaseId ?? null).toBe(
        scenario === "fresh login proof" ? known.id : null,
      );
    },
  );

  it("keeps purchase repair open when Product research reaches a sign-in", async () => {
    const { grant, home, next } = await setup(true);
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
    const account = {
      vendorAccountId: home.account.id,
      ledgerPartyId: home.party.id,
    };
    const { rows } = await q().execute<{
      repair: boolean;
      listings: boolean;
    }>(sql`
      SELECT ${signedInSince(account)} AS repair, ${signedInSince(account, true)} AS listings
    `);
    expect(rows).toEqual([{ repair: true, listings: false }]);
    expect(
      (await readProductCaptureStatus(ctx.db, grant, waiting.shortcode))
        ?.pendingIntervention?.interventionId,
    ).toBe(command.id);
    expect(
      await respondProductCaptureIntervention(
        ctx.db,
        grant,
        waiting.shortcode,
        {
          action: "continue",
          interventionId: command.id,
          taskId: command.id,
        },
        true,
      ),
    ).toMatchObject({ accepted: true });
    const retry = await next();
    await reportBrowserCommandResult(ctx.db, grant, retry.id, {
      outcome: "failed",
      claimToken: retry.claimToken,
      errorCode: "login_required",
      errorMessage: "Synthetic sign-in still required",
    });
    expect(
      (await readProductCaptureStatus(ctx.db, grant, retry.runShortcode))
        ?.pendingIntervention,
    ).toBeNull();
    expect(
      (await readProductCaptureStatus(ctx.db, grant, waiting.shortcode))
        ?.pendingIntervention,
    ).toBeNull();
  });

  it("finds a due retry beyond a full page of stale accepted lines", async () => {
    const { grant, home } = await setup();
    const admitted = await load(
      await admitProductCaptureResearch(ctx.db, grant),
    );
    // Leave the real retry at the back of the due queue.
    const input = productCaptureInput.parse(admitted.input);
    await q()
      .update(run)
      .set({
        input: { ...input, result: "timeout" },
        status: "completed",
        endedAt: new Date(Date.now() - 10 * 60_000),
      })
      .where(eq(run.id, admitted.id));
    for (let index = 0; index < 12; index++) {
      await insert(ctx.db, "run", {
        actorUserId: grant.member.userId,
        actorName: grant.memberName,
        actorEmail: "",
        actorLedgerPartyShortcode: home.party.shortcode,
        actorLedgerPartyName: grant.memberName,
        actorLedgerPartyKind: "person",
        ledgerPartyId: grant.member.ledgerPartyId,
        purpose: "product_enrichment",
        trigger: "scheduled",
        cause: "scheduled",
        status: "completed",
        clientKey: "product-capture-research:" + crypto.randomUUID(),
        endedAt: new Date(Date.now() - 20 * 60_000),
        input: {
          ...input,
          result: "timeout",
          binding: { ...input.binding, expenseId: crypto.randomUUID() },
        },
      });
    }
    expect(await admitProductCaptureResearch(ctx.db, grant)).toBeNull();
    const retried = await load(
      await admitProductCaptureResearch(ctx.db, grant),
    );
    expect(retried.input).toMatchObject({ retryOf: admitted.id });
  });

  it("defers research interrupted by quiet hours until a new lease is allowed", async () => {
    const { grant, next } = await setup();
    const admitted = await load(
      await admitProductCaptureResearch(ctx.db, grant),
    );
    const command = await next();
    Object.assign(globalThis, {
      [clock]: Date.parse("2026-08-12T06:30:00Z") - Date.now(),
    });
    expect(
      await reportBrowserCommandResult(ctx.db, grant, command.id, {
        outcome: "failed",
        claimToken: command.claimToken,
        errorCode: "timeout",
        errorMessage: "Synthetic quiet-hours interruption",
      }),
    ).toEqual({ accepted: false, status: "cancelled" });
    const due = new Date(Date.now() + 6 * 60_000);
    expect(await admitProductCaptureResearch(ctx.db, grant, due)).toBeNull();
    Object.assign(globalThis, {
      [clock]: Date.parse("2026-08-12T18:00:00Z") - Date.now(),
    });
    const retry = await load(
      await admitProductCaptureResearch(ctx.db, grant, due),
    );
    expect(retry.input).toMatchObject({ retryOf: admitted.id });
  });

  it("does not re-admit a member-stopped Capture Run", async () => {
    const { grant } = await setup();
    const admitted = await load(
      await admitProductCaptureResearch(ctx.db, grant),
    );
    await q()
      .update(run)
      .set({ status: "cancelled", endedAt: new Date() })
      .where(eq(run.id, admitted.id));
    const later = new Date(Date.now() + 10 * 60_000);
    expect(await admitProductCaptureResearch(ctx.db, grant, later)).toBeNull();
    expect(
      (await load(parseShortcodeFor("run", admitted.shortcode))).status,
    ).toBe("cancelled");
  });

  it("expires the lease and offers one new Run after the retry delay", async () => {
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

    const due = new Date(Date.now() + 6 * 60_000);
    const retry = await load(
      await admitProductCaptureResearch(ctx.db, grant, due),
    );
    expect(retry.input).toMatchObject({ retryOf: admitted.id });
    expect(retry.id).not.toBe(admitted.id);
    const expiredAgain = new Date(due.getTime() + 6 * 60_000);
    expect(
      (await claimNextBrowserCommand(ctx.db, grant, expiredAgain, true, true))
        .command,
    ).toBeNull();
    expect(
      await admitProductCaptureResearch(ctx.db, grant, expiredAgain),
    ).toBeNull();
    expect(
      await admitProductCaptureResearch(
        ctx.db,
        grant,
        new Date(expiredAgain.getTime() + 6 * 60_000),
      ),
    ).toBeNull();
  });

  it("backs off unattended product research and purchase-gap admission after a terminal redirect, expires on schedule, and stays separate from store stops", async () => {
    const { grant, home, otherProduct, recordPublicResult, next } =
      await setup();
    const gapOrder = await home.order("SYN-GAP-1");
    await pay(home, gapOrder);

    const startAt = new Date();
    const first = await load(
      await admitProductCaptureResearch(ctx.db, grant, startAt),
    );
    const command = await next();
    expect(command.storeName).toBe(home.vendor.name);
    expect(command.target).toMatchObject({
      kind: "product",
      label: `${home.vendor.name} · ${PRODUCT}`,
    });
    await recordPublicResult(otherProduct);
    await reportBrowserCommandResult(
      ctx.db,
      grant,
      command.id,
      {
        outcome: "failed",
        claimToken: command.claimToken,
        errorCode: "host_changed",
        errorMessage: "Page redirected to a different host.",
        redirectOrigin: "https://unrelated.example",
      },
      startAt,
    );

    const finished = await load(parseShortcodeFor("run", first.shortcode));
    expect(finished.input).toMatchObject({
      result: "unresolved",
      observedRedirectOrigin: "https://unrelated.example",
    });
    expect(finished.input).not.toHaveProperty("redirectOrigin");

    // Failed product research reports `status: "failed"` to Chrome and creates no sign-in prompt or store stop.
    expect(
      await readProductCaptureStatus(ctx.db, grant, first.shortcode),
    ).toMatchObject({
      status: "failed",
      pendingIntervention: null,
    });
    const accountScope = {
      vendorAccountId: home.account.id,
      ledgerPartyId: home.party.id,
    };
    const { rows: stopCheck } = await q().execute<{
      repair: boolean;
      listings: boolean;
    }>(sql`
      SELECT ${signedInSince(accountScope)} AS repair, ${signedInSince(accountScope, true)} AS listings
    `);
    expect(stopCheck).toEqual([{ repair: true, listings: true }]);

    // Both idle product research (for a different product) and idle purchase-gap admission are held back.
    const duringBackoff = new Date(
      startAt.getTime() + UNATTENDED_REDIRECT_BACKOFF_MS - 60_000,
    );
    expect(
      await admitProductCaptureResearch(ctx.db, grant, duringBackoff),
    ).toBeNull();
    expect(await admitPurchaseGap(ctx.db, grant, duringBackoff)).toBeNull();

    // Once the bounded back-off expires, unattended admission resumes.
    const afterExpiry = new Date(
      startAt.getTime() + UNATTENDED_REDIRECT_BACKOFF_MS + 60_000,
    );
    const resumed = await admitProductCaptureResearch(
      ctx.db,
      grant,
      afterExpiry,
    );
    expect(resumed).toBeTruthy();
  });

  it("does not set redirect back-off for host_changed failures without a changed origin", async () => {
    const { grant, otherProduct, recordPublicResult, next } = await setup();
    await recordPublicResult(otherProduct);

    const startAt = new Date();
    const first = await load(
      await admitProductCaptureResearch(ctx.db, grant, startAt),
    );
    const command = await next();
    await reportBrowserCommandResult(
      ctx.db,
      grant,
      command.id,
      {
        outcome: "failed",
        claimToken: command.claimToken,
        errorCode: "host_changed",
        errorMessage: "Page navigated away during observation.",
      },
      startAt,
    );
    expect(
      (await load(parseShortcodeFor("run", first.shortcode))).input,
    ).not.toHaveProperty("observedRedirectOrigin");

    // Different product at the same account stays eligible immediately.
    expect(
      await admitProductCaptureResearch(
        ctx.db,
        grant,
        new Date(startAt.getTime() + 1_000),
      ),
    ).toBeTruthy();
  });

  it("exempts member-started work during redirect back-off and clears back-off on later success", async () => {
    const { grant, home, otherProduct, recordPublicResult, next } =
      await setup();
    const gapOrder = await home.order("SYN-GAP-2");
    await pay(home, gapOrder);
    await recordPublicResult(otherProduct);

    const startAt = new Date();
    await admitProductCaptureResearch(ctx.db, grant, startAt);
    const command = await next();
    await reportBrowserCommandResult(
      ctx.db,
      grant,
      command.id,
      {
        outcome: "failed",
        claimToken: command.claimToken,
        errorCode: "host_changed",
        errorMessage: "Page redirected to a different host.",
        redirectOrigin: "https://unrelated.example",
      },
      startAt,
    );
    expect(
      await admitProductCaptureResearch(
        ctx.db,
        grant,
        new Date(startAt.getTime() + 1_000),
      ),
    ).toBeNull();
    expect(
      await admitPurchaseGap(
        ctx.db,
        grant,
        new Date(startAt.getTime() + 1_000),
      ),
    ).toBeNull();

    // Member-started investigation at the same store is exempt, and its completed seed read clears back-off.
    const manualAt = new Date(startAt.getTime() + 5_000);
    const started = await startBrowserInvestigateFromGrant(ctx.db, grant, {
      targetKind: "purchase",
      shortcode: parseShortcodeFor("purchase", gapOrder.shortcode),
      mode: "repair",
      url: pageOf("SYN-GAP-2"),
      initialObservation: {
        url: pageOf("SYN-GAP-2"),
        finalUrl: pageOf("SYN-GAP-2"),
        origin: ORIGIN,
        title: "Order SYN-GAP-2",
        kind: "order",
        headings: ["Order SYN-GAP-2"],
        text: orderProof("SYN-GAP-2", gapOrder.date!),
        tables: [],
        identifiers: {},
        links: [],
        images: [],
        challenge: { detected: false },
        truncated: false,
        observedAt: manualAt.toISOString(),
      },
    });
    expect(started.runShortcode).toBeTruthy();
    await q()
      .update(browserAgentCommand)
      .set({ completedAt: manualAt })
      .where(
        eq(browserAgentCommand.runId, parseEntityId("run", started.runId)),
      );

    // Later success cleared the back-off immediately for idle admission.
    expect(
      await admitProductCaptureResearch(
        ctx.db,
        grant,
        new Date(manualAt.getTime() + 1_000),
      ),
    ).toBeTruthy();
  });

  it("backs off both idle purchase-gap and idle product research after a terminal unattended purchase-gap redirect", async () => {
    const { grant, home } = await setup();
    const firstOrder = await home.order("SYN-GAP-A");
    const secondOrder = await home.order("SYN-GAP-B");
    await pay(home, firstOrder);
    await pay(home, secondOrder);

    const startAt = new Date();
    const gapCode = await admitPurchaseGap(ctx.db, grant, startAt);
    expect(gapCode).toBeTruthy();
    const startedGap = await load(gapCode);
    const initialUrl = (startedGap.input as { initialUrl?: string | null })
      .initialUrl;
    if (!initialUrl) throw new Error("Expected purchase-gap initialUrl");
    await visit(gapCode, initialUrl);
    const { command } = await claimNextBrowserCommand(
      ctx.db,
      grant,
      startAt,
      true,
      true,
    );
    if (!command) throw new Error("Expected purchase-gap browser command");
    expect(command.storeName).toBe(home.vendor.name);
    expect(command.target?.label).toContain(home.vendor.name);

    await reportBrowserCommandResult(
      ctx.db,
      grant,
      command.id,
      {
        outcome: "failed",
        claimToken: command.claimToken,
        errorCode: "host_changed",
        errorMessage: "Page redirected to a different host.",
        redirectOrigin: "https://other-gateway.example",
      },
      startAt,
    );
    const gapRun = await load(gapCode);
    expect(gapRun.input).toMatchObject({
      observedRedirect: {
        origin: "https://other-gateway.example",
        commandId: command.id,
      },
    });
    // Mark the purchase-gap Run terminal (unresolved).
    await q()
      .update(run)
      .set({ status: "failed", endedAt: startAt })
      .where(eq(run.id, gapRun.id));

    // Neither a second purchase-gap order nor idle product research is admitted during back-off.
    const checkAt = new Date(startAt.getTime() + 60_000);
    expect(await admitPurchaseGap(ctx.db, grant, checkAt)).toBeNull();
    expect(
      await admitProductCaptureResearch(ctx.db, grant, checkAt),
    ).toBeNull();
    // Both become eligible again after expiry.
    const expiredAt = new Date(
      startAt.getTime() + UNATTENDED_REDIRECT_BACKOFF_MS + 60_000,
    );
    expect(
      await admitProductCaptureResearch(ctx.db, grant, expiredAt),
    ).toBeTruthy();
  });
});
