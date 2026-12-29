import type {
  BrowserRunInterventionInput,
  BrowserRunInterventionOut,
  BrowserRunStatusOut,
} from "@cubby/schemas/browser-companion";
import {
  BROWSER_COMMAND_TTL_MS,
  browserCommandStatus,
  type BrowserAgentCommandResultInput,
  type BrowserAgentCommandResultOut,
  type BrowserCommandObservation,
} from "@cubby/schemas/browser-repair";
import {
  parseEntityId,
  parseShortcodeFor,
  type RunId,
} from "@cubby/schemas/identifiers";
import {
  CAPTURE_PRODUCT_KIND,
  productCaptureInput,
  type CaptureProductVisit,
  type ProductCaptureInput,
} from "@cubby/schemas/product-capture-research";
import {
  runPurpose,
  runStatus,
  runTargetOutcomeReceipt,
  runTrigger,
} from "@cubby/schemas/run-fields";
import { and, eq, gt, isNull, sql } from "drizzle-orm";

import {
  applyProductResearchFacts,
  lockProductResearchTarget,
  scheduledProductCapture,
} from "~/domains/product/server/repo/product-research-facts";
import { readPublicCaptureDisputes } from "~/domains/product/server/repo/public-product-research";
import { insertOperation } from "~/domains/run/server/repo/run-operation";
import type { Database, DrizzleTransaction } from "~/server/db";
import { advisoryXactLock } from "~/server/db/advisory-lock";
import { browserAgentCommand } from "~/server/db/browser-companion-schema";
import { notifyCaptureCommands } from "~/server/db/freshness/client";
import {
  boundTransaction,
  databaseForTransaction,
  runAfterCommit,
  withTransaction,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { hasExclusiveMoneyLock, withMoneyLock } from "~/server/db/money-lock";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { ledgerParty, run } from "~/server/db/schema";
import { recordChange } from "~/server/generic/changes/repo/change";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";
import { sha256CanonicalJson } from "~/server/lib/canonical-json";
import { quietHoursEndAt } from "~/server/machinery/cron-gate/policy";

import { foldTitle } from "../policy/order-item-evidence";
import {
  exactListingFacts,
  orderedProductAxes,
  orderedProductListing,
  orderVariantHints,
  productHistoryLead,
  type CapturedProductFact,
} from "../policy/product-research-page";
import { bare, sameAddress, unattendedPage } from "../policy/unattended-repair";
import { lockLiveGrant } from "../repo/grants";
import {
  OTHER_LOGIN,
  proveAccountHistoryPage,
  proveAccountOrderPage,
} from "../repo/history-walk";
import { unattendedEnabled } from "../repo/itemization-switch";
import {
  CAPTURE_PRODUCT_EVIDENCE,
  captureOrderTitles,
  captureStoreAllows,
  currentPublicCapturePrior,
  latestProductCaptureStoreStop,
  liveProductCaptureSource,
  pendingProductCaptureResumes,
  productCaptureBusy,
  productCaptureKey,
  productCapturePlans,
  productOrderAccountProof,
} from "../repo/product-capture-target";
import type { ActiveGrant } from "./capture-endpoint";

export const PRODUCT_CAPTURE_COMMAND = "product-capture:";
const SUMMARY = "Read store evidence for Product research";
const MAX_HISTORY_PAGES = 20;
const LIVE = and(
  scheduledProductCapture(),
  notDeleted(run),
  isNull(run.retiredAt),
);

type Command = typeof browserAgentCommand.$inferSelect;
type Source = NonNullable<Awaited<ReturnType<typeof liveProductCaptureSource>>>;
type ResearchTarget = NonNullable<
  Awaited<ReturnType<typeof lockProductResearchTarget>>
>;
type Result = NonNullable<ProductCaptureInput["result"]>;

const memberScope = ({ member }: ActiveGrant) =>
  and(
    eq(run.actorUserId, member.userId),
    eq(run.ledgerPartyId, member.ledgerPartyId),
  );

/** An expired or interrupted page is spent. A lost lease is never reissued. */
async function retireExpiredResearch(
  db: Database,
  grant: ActiveGrant,
  now: Date,
) {
  const q = repositoryQueries(db);
  await q
    .update(run)
    .set({
      status: "completed",
      endedAt: now,
      dispatchError: "Chrome did not return this Product research page.",
      input: sql`${run.input} || jsonb_build_object('result', ${"timeout"}::text)`,
    })
    .where(
      and(
        LIVE,
        memberScope(grant),
        eq(run.status, runStatus.enum.running),
        sql`EXISTS (
      SELECT 1 FROM ${browserAgentCommand} cmd
      WHERE cmd."runId" = ${run.id} AND cmd.id::text = ${run.input}->'visit'->>'id'
        AND cmd.status IN (${browserCommandStatus.enum.expired}, ${browserCommandStatus.enum.cancelled})
    )`,
      ),
    );
}

function captureVisit(
  kind: CaptureProductVisit["kind"],
  url: string,
): CaptureProductVisit {
  return { id: crypto.randomUUID(), kind, url };
}

async function queueCaptureVisit(
  tx: DrizzleTransaction,
  runId: RunId,
  generation: string,
  grant: ActiveGrant,
  visit: CaptureProductVisit,
  now: Date,
) {
  await tx.insert(browserAgentCommand).values({
    id: visit.id,
    runId,
    generation,
    piTaskId: PRODUCT_CAPTURE_COMMAND + visit.id,
    ledgerPartyId: grant.member.ledgerPartyId,
    userId: grant.member.userId,
    targetGrantId: grant.grantId,
    kind:
      visit.kind === "order" || visit.kind === "listing" ? "follow" : "read",
    url: visit.url,
    expectedHost: new URL(visit.url).hostname,
    status: "pending",
    expiresAt: new Date(now.getTime() + BROWSER_COMMAND_TTL_MS),
    createdAt: now,
    updatedAt: now,
  });
  await runAfterCommit(tx, () =>
    notifyCaptureCommands(grant.member.userId, visit.id, now.getTime()),
  );
}

type AdmissionScan = NonNullable<Parameters<typeof productCapturePlans>[3]>;

async function* captureAdmissionPlans(
  db: Database,
  grant: ActiveGrant,
  scan?: AdmissionScan,
) {
  for (const resume of await pendingProductCaptureResumes(db, grant))
    yield* productCapturePlans(db, grant, resume);
  yield* productCapturePlans(db, grant, undefined, scan);
}

/** The browser is idle, and its member has a public Run with a recorded result.
 * This Run only owns browser visits and completion evidence. */
export async function admitProductCaptureResearch(
  db: Database,
  grant: ActiveGrant,
  now = new Date(),
  scan?: AdmissionScan,
) {
  if (
    !grant.unattended ||
    quietHoursEndAt(now.getTime() + BROWSER_COMMAND_TTL_MS)
  )
    return null;
  if (!(await unattendedEnabled(db, grant.member.ledgerPartyId))) return null;
  await retireExpiredResearch(db, grant, now);
  if (await productCaptureBusy(db, grant.member)) return null;
  for await (const plan of captureAdmissionPlans(db, grant, scan)) {
    const admitted = await withMoneyLock(db, (locked) =>
      withTransaction(locked, async (tx) => {
        const current = databaseForTransaction(tx);
        if (await lockLiveGrant(current, grant.member, grant.grantId))
          return null;
        await advisoryXactLock(tx, "purchase-gap", "household");
        if (
          !(await unattendedEnabled(current, grant.member.ledgerPartyId)) ||
          (await productCaptureBusy(current, grant.member))
        )
          return null;
        const { purchaseId, expenseId, observationId, lineKey, productId } =
          plan.line;
        const binding = { purchaseId, expenseId, observationId, lineKey };
        const { value: again } = await productCapturePlans(current, grant, {
          publicRunId: plan.publicRunId,
          binding,
          recoveryOf: plan.recoveryOf,
        }).next();
        if (!again || again.evidenceKey !== plan.evidenceKey) return null;
        const target = await lockProductResearchTarget(
          tx,
          parseEntityId("product", productId),
        );
        if (
          !target ||
          (target.brandId &&
            target.categoryId &&
            target.model &&
            target.size &&
            target.color &&
            target.gtins.length > 0)
        )
          return null;
        if (
          !(await currentPublicCapturePrior(
            current,
            grant.member,
            again.publicRunId,
            productId,
            target.revision,
          ))
        )
          return null;
        const clientKey = await productCaptureKey(again, target.revision);
        if (
          await repositoryQueries(current).$count(
            run,
            eq(run.clientKey, clientKey),
          )
        )
          return null;
        const usingKnownOrder = !!again.historyUrl && !!again.knownOrder;
        const address = usingKnownOrder
          ? again.knownOrder?.url
          : (again.directUrl ?? again.historyUrl);
        if (!address) return null;
        const visit = captureVisit(
          usingKnownOrder
            ? "login_proof"
            : again.directUrl
              ? "order"
              : "history",
          address,
        );
        const input = productCaptureInput.parse({
          kind: CAPTURE_PRODUCT_KIND,
          publicRunId: again.publicRunId,
          productId,
          revision: target.revision,
          targetGrantId: grant.grantId,
          accountId: again.account.vendorAccountId,
          vendorId: again.account.vendorId,
          orderNumber: again.orderNumber,
          directUrl: again.directUrl,
          historyUrl: again.historyUrl,
          knownOrder: again.knownOrder,
          restoredBy: again.restoredBy,
          recoveryOf: again.recoveryOf,
          binding,
          evidenceKey: again.evidenceKey,
          visitedHistory:
            visit.kind === "history" && again.historyUrl
              ? [again.historyUrl]
              : [],
          visit,
        });
        const generation = crypto.randomUUID();
        const [party] = await tx
          .select({ shortcode: ledgerParty.shortcode })
          .from(ledgerParty)
          .where(eq(ledgerParty.id, grant.member.ledgerPartyId));
        if (!party) return null;
        const created = await insertWithShortcode(tx, "run", {
          purpose: runPurpose.enum.product_enrichment,
          trigger: runTrigger.enum.scheduled,
          cause: "scheduled",
          status: runStatus.enum.running,
          clientKey,
          input,
          notes: SUMMARY,
          dispatchEventId: generation,
          actorUserId: grant.member.userId,
          actorName: grant.memberName,
          actorEmail: "",
          actorLedgerPartyShortcode: party.shortcode,
          actorLedgerPartyName: grant.memberName,
          actorLedgerPartyKind: "person",
          ledgerPartyId: grant.member.ledgerPartyId,
          vendorId: parseEntityId("vendor", input.vendorId),
          vendorAccountId: parseEntityId("vendorAccount", input.accountId),
        });
        await queueCaptureVisit(tx, created.id, generation, grant, visit, now);
        return parseShortcodeFor("run", created.shortcode);
      }),
    );
    if (admitted) return admitted;
  }
  return null;
}

async function productCaptureScopeAllowed(
  db: Database,
  grant: ActiveGrant,
  scope: ProductCaptureInput,
  command: Command,
  now: Date,
) {
  return (
    !scope.result &&
    scope.targetGrantId === grant.grantId &&
    command.targetGrantId === grant.grantId &&
    scope.visit.id === command.id &&
    scope.visit.url === command.url &&
    !quietHoursEndAt(now.getTime()) &&
    (await unattendedEnabled(db, grant.member.ledgerPartyId)) &&
    (await liveProductCaptureSource(db, grant.member, scope))
  );
}

export async function productCaptureClaimAllowed(
  db: Database,
  grant: ActiveGrant,
  rawInput: unknown,
  command: Command,
  now: Date,
) {
  const scope = productCaptureInput.safeParse(rawInput).data;
  const tx = boundTransaction(db);
  if (
    !scope ||
    !tx ||
    !hasExclusiveMoneyLock(db) ||
    !(await productCaptureScopeAllowed(db, grant, scope, command, now))
  )
    return false;
  const target = await lockProductResearchTarget(
    tx,
    parseEntityId("product", scope.productId),
  );
  return target?.revision === scope.revision;
}

/** Only a poll with an eligible Product command needs the Product write fence. */
export async function hasPendingProductCapture(
  db: Database,
  grant: ActiveGrant,
  now: Date,
) {
  if (!grant.unattended || quietHoursEndAt(now.getTime())) return false;
  const [pending] = await repositoryQueries(db)
    .select({ id: browserAgentCommand.id })
    .from(browserAgentCommand)
    .where(
      and(
        eq(browserAgentCommand.ledgerPartyId, grant.member.ledgerPartyId),
        eq(browserAgentCommand.userId, grant.member.userId),
        eq(browserAgentCommand.targetGrantId, grant.grantId),
        eq(browserAgentCommand.status, browserCommandStatus.enum.pending),
        gt(browserAgentCommand.expiresAt, now),
        sql`starts_with(${browserAgentCommand.piTaskId}, ${PRODUCT_CAPTURE_COMMAND})`,
      ),
    )
    .limit(1);
  return !!pending;
}

type NextCapture =
  | { stop: Result; detail: string; errorCode?: string; loginProvedBy?: string }
  | { visit: CaptureProductVisit; patch: Partial<ProductCaptureInput> }
  | { facts: CapturedProductFact[] };

const stop = (result: Result, detail: string, errorCode?: string) => ({
  stop: result,
  detail,
  errorCode,
});

/** Reuse the approved history once when its direct order address is stale. */
function startHistoryAfterDirectOrder(scope: ProductCaptureInput) {
  const { visit, directUrl, historyUrl, visitedHistory, orderFoundInHistory } =
    scope;
  if (
    visit.kind !== "order" ||
    !directUrl ||
    !sameAddress(visit.url, directUrl) ||
    !historyUrl ||
    visitedHistory.length ||
    orderFoundInHistory
  )
    return null;
  return {
    visit: captureVisit("history", historyUrl),
    patch: { visitedHistory: [historyUrl] },
  };
}

function browserStopped(errorCode: string): NextCapture {
  if (errorCode === "login_required")
    return stop(
      "sign_in",
      "Sign in to this store in Chrome to continue Product research.",
      errorCode,
    );
  if (errorCode === "captcha")
    return stop(
      "challenge",
      "Complete the store’s check in Chrome to continue Product research.",
      errorCode,
    );
  if (errorCode === "timeout")
    return stop("timeout", "The store page did not return in time.", errorCode);
  return stop(
    "unresolved",
    "Chrome could not verify this store page.",
    errorCode,
  );
}

async function nextCapture(
  db: Database,
  member: ActiveGrant["member"],
  scope: ProductCaptureInput,
  { account, line }: Source,
  page: BrowserCommandObservation,
  target: ResearchTarget,
): Promise<NextCapture> {
  const { visit } = scope;
  if (page.challenge.detected)
    return browserStopped(page.challenge.reason ?? "login_required");
  if (page.incomplete)
    return (
      (sameAddress(page.finalUrl, visit.url) &&
        startHistoryAfterDirectOrder(scope)) ||
      stop("unresolved", "The store did not show the requested page.")
    );
  if (!sameAddress(page.finalUrl, visit.url)) {
    if (
      visit.kind === "order" &&
      !scope.orderFoundInHistory &&
      scope.historyUrl &&
      sameAddress(page.finalUrl, scope.historyUrl) &&
      new URL(scope.historyUrl).origin === new URL(visit.url).origin &&
      (await captureStoreAllows(db, member, account, scope.historyUrl))
    )
      return nextCaptureHistory(
        db,
        member,
        {
          ...scope,
          visitedHistory: [scope.historyUrl],
        },
        page,
        scope.historyUrl,
      );
    return stop("unresolved", "The store did not show the requested page.");
  }
  if (visit.kind === "login_proof") {
    if (!scope.knownOrder || !scope.historyUrl)
      return stop("unresolved", "This account proof had no approved history.");
    const proof = await proveAccountOrderPage(
      db,
      member,
      account,
      scope.knownOrder,
      page,
    );
    return {
      visit: captureVisit("history", scope.historyUrl),
      patch: {
        ...(proof && { loginProvedBy: visit.id }),
        visitedHistory: [scope.historyUrl],
      },
    };
  }
  if (visit.kind === "history")
    return nextCaptureHistory(db, member, scope, page, visit.url);
  if (visit.kind === "order")
    return await nextOrderListing(db, member, scope, { account, line }, page);
  if (!scope.orderProvedBy)
    return stop(
      "unresolved",
      "The store listing was not linked by a verified order.",
    );
  const axes = scope.orderedAxes ?? {};
  return {
    facts: exactListingFacts(
      page,
      visit.url,
      {
        title: line.title,
        color: axes.color ?? line.color,
        size: axes.size ?? line.size,
        sku: axes.sku ?? line.sku,
        gtin: axes.gtin ?? null,
      },
      axes,
      scope.orderVariantHints,
      target,
    ),
  };
}

async function nextCaptureHistory(
  db: Database,
  member: ActiveGrant["member"],
  scope: ProductCaptureInput,
  page: BrowserCommandObservation,
  url: string,
): Promise<NextCapture> {
  if (!scope.historyUrl)
    return stop("unresolved", "This order history has no approved address.");
  const history = await proveAccountHistoryPage(
    db,
    member,
    scope.vendorId,
    url,
    page,
  );
  if (!history.page)
    return stop(
      history.errorCode === OTHER_LOGIN ? "identity" : "unresolved",
      history.errorMessage,
      history.errorCode,
    );
  const lead = productHistoryLead(
    history.page,
    scope.historyUrl,
    scope.orderNumber,
    scope.visitedHistory,
  );
  if (!lead)
    return stop(
      "unresolved",
      "The history did not link the exact order unambiguously.",
    );
  if (
    lead.kind === "history" &&
    scope.visitedHistory.length >= MAX_HISTORY_PAGES
  )
    return stop(
      "unresolved",
      "The order was beyond this Run’s history page limit.",
    );
  return {
    visit: captureVisit(lead.kind, lead.url),
    patch: {
      visitedHistory:
        lead.kind === "history"
          ? [...scope.visitedHistory, lead.url]
          : scope.visitedHistory,
      ...(lead.kind === "order" && { orderFoundInHistory: true }),
    },
  };
}

async function nextOrderListing(
  db: Database,
  member: ActiveGrant["member"],
  scope: ProductCaptureInput,
  { account, line }: Source,
  page: BrowserCommandObservation,
): Promise<NextCapture> {
  const { visit } = scope;
  const others = await captureOrderTitles(db, line);
  const proof = unattendedPage(
    page,
    visit.url,
    scope.orderNumber,
    new Set(page.links.map(({ label }) => foldTitle(label))),
  );
  if (!proof.page)
    return (
      startHistoryAfterDirectOrder(scope) ??
      stop("unresolved", proof.errorMessage)
    );
  const login = await productOrderAccountProof(
    db,
    member,
    { account, line },
    proof.page,
    !!(scope.loginProvedBy && scope.orderFoundInHistory),
  );
  if (login === "wrong_member")
    return stop(
      "identity",
      "This order shows another member’s account.",
      OTHER_LOGIN,
    );
  if (login !== "proved")
    return stop("unresolved", "This order did not prove the member’s account.");
  const loginProvedBy = scope.loginProvedBy ?? visit.id;
  const url = orderedProductListing(proof.page, line.title, others);
  const axes = orderedProductAxes(proof.page, line.title);
  const hints = orderVariantHints(proof.page);
  if (
    (["color", "size", "sku"] as const).some(
      (field) =>
        axes[field] &&
        line[field] &&
        axes[field]?.toLowerCase() !== line[field]?.toLowerCase(),
    )
  )
    return {
      ...stop(
        "unresolved",
        "The ordered options disagree with the accepted receipt.",
      ),
      loginProvedBy,
    };
  if (!url)
    return {
      ...stop("unresolved", "The order did not link this item to one listing."),
      loginProvedBy,
    };
  return {
    visit: captureVisit("listing", url),
    patch: {
      orderProvedBy: visit.id,
      loginProvedBy,
      orderedAxes: axes,
      orderVariantHints: hints,
    },
  };
}

export async function isProductCaptureCommand(
  db: Database,
  grant: ActiveGrant,
  commandId: string,
) {
  return (
    (await repositoryQueries(db).$count(
      browserAgentCommand,
      and(
        eq(browserAgentCommand.id, commandId),
        eq(browserAgentCommand.userId, grant.member.userId),
        eq(browserAgentCommand.ledgerPartyId, grant.member.ledgerPartyId),
        sql`starts_with(${browserAgentCommand.piTaskId}, ${PRODUCT_CAPTURE_COMMAND})`,
      ),
    )) > 0
  );
}

/** Lease, consent, account, accepted line and Product revision are all fenced
 * before any retained fact or Product write. No Pi service sees these pages. */
export function reportProductCaptureCommand(
  db: Database,
  grant: ActiveGrant,
  commandId: string,
  report: BrowserAgentCommandResultInput,
  now: Date,
): Promise<BrowserAgentCommandResultOut> {
  return withMoneyLock(db, (locked) =>
    withTransaction(locked, async (tx) => {
      const current = databaseForTransaction(tx);
      if (await lockLiveGrant(current, grant.member, grant.grantId))
        return { accepted: false, status: "cancelled" };
      const [command] = await tx
        .select()
        .from(browserAgentCommand)
        .where(
          and(
            eq(browserAgentCommand.id, commandId),
            eq(browserAgentCommand.userId, grant.member.userId),
            eq(browserAgentCommand.ledgerPartyId, grant.member.ledgerPartyId),
          ),
        )
        .for("no key update");
      if (!command) return { accepted: false, status: "expired" };
      if (!validCaptureLease(command, grant, report.claimToken, now))
        return { accepted: false, status: command.status };
      const [owner] = await tx
        .select()
        .from(run)
        .where(
          and(
            LIVE,
            memberScope(grant),
            eq(run.id, command.runId),
            eq(run.status, runStatus.enum.running),
            eq(run.dispatchEventId, command.generation),
          ),
        )
        .for("no key update");
      const scope = productCaptureInput.safeParse(owner?.input).data;
      if (!scope) return await cancelProductCapture(tx, command, scope, now);
      const source = await productCaptureScopeAllowed(
        current,
        grant,
        scope,
        command,
        now,
      );
      if (!source) return await cancelProductCapture(tx, command, scope, now);
      const target = await lockProductResearchTarget(
        tx,
        parseEntityId("product", scope.productId),
      );
      if (!target || target.revision !== scope.revision)
        return await cancelProductCapture(tx, command, scope, now);

      const page =
        report.outcome === "completed"
          ? {
              ...report.observation,
              // Only the server-side clock names an observation in a fact receipt.
              observedAt: now.toISOString(),
            }
          : null;
      // Discard the redirected page. The separately approved history can
      // still locate the order, once, without trusting the redirect target.
      const fallback =
        report.outcome === "failed" && report.errorCode === "host_changed"
          ? startHistoryAfterDirectOrder(scope)
          : null;
      const next: NextCapture = page
        ? await nextCapture(current, grant.member, scope, source, page, target)
        : (fallback ??
          browserStopped(
            report.outcome === "failed" ? report.errorCode : "unavailable",
          ));
      if (
        "visit" in next &&
        !(await captureStoreAllows(
          current,
          grant.member,
          source.account,
          next.visit.url,
        ))
      ) {
        return await finishUnresolved(
          tx,
          command,
          {
            ...scope,
            loginProvedBy: next.patch.loginProvedBy ?? scope.loginProvedBy,
          },
          now,
          "The next store page is outside this account’s approved origins.",
        );
      }
      if ("stop" in next) {
        await settleCaptureCommand(tx, command, "failed", now, {
          errorCode: next.errorCode,
          errorMessage: next.detail,
        });
        await finishCapture(
          tx,
          command.runId,
          {
            ...scope,
            loginProvedBy: next.loginProvedBy ?? scope.loginProvedBy,
          },
          next.stop,
          now,
          next.detail,
        );
        return { accepted: true, status: "failed" };
      }
      if (fallback) {
        await settleCaptureCommand(tx, command, "failed", now, {
          errorCode: "host_changed",
          errorMessage: "The store redirected the order page.",
        });
      } else
        await settleCaptureCommand(tx, command, "completed", now, {
          observation: page && {
            ...bare(page, command.url),
            title: "Store evidence read",
            kind: page.kind,
            ...("visit" in next &&
              next.visit.kind === "listing" && {
                links: [
                  {
                    ref: "listing",
                    label: "Ordered item listing",
                    kind: "product" as const,
                    href: next.visit.url,
                  },
                ],
              }),
          },
        });
      if ("visit" in next) {
        await tx
          .update(run)
          .set({
            input: productCaptureInput.parse({
              ...scope,
              ...next.patch,
              visit: next.visit,
            }),
            updatedAt: now,
          })
          .where(eq(run.id, command.runId));
        await queueCaptureVisit(
          tx,
          command.runId,
          command.generation,
          grant,
          next.visit,
          now,
        );
      } else {
        const sourceRef = CAPTURE_PRODUCT_EVIDENCE + ":" + command.id;
        const evidence = {
          productId: scope.productId,
          revision: scope.revision,
          publicRunId: scope.publicRunId,
          binding: scope.binding,
          orderCommandId: scope.orderProvedBy ?? null,
          listingCommandId: command.id,
          orderedAxes: scope.orderedAxes ?? {},
          facts: next.facts,
        };
        await insertOperation(tx, {
          runId: command.runId,
          operationId: sourceRef,
          kind: CAPTURE_PRODUCT_EVIDENCE,
          state: "completed",
          inputFingerprint: await sha256CanonicalJson(evidence),
          result: evidence,
        });
        const disputed = await readPublicCaptureDisputes(
          tx,
          parseEntityId("run", scope.publicRunId),
        );
        const facts = next.facts.filter(({ field }) => !disputed.has(field));
        const writes = facts.length
          ? await applyProductResearchFacts(tx, {
              runId: command.runId,
              generation: command.generation,
              member: grant.member,
              target,
              expectedRevision: scope.revision,
              facts,
              source: "capture",
              sourceRef,
            })
          : [];
        const saved = !!writes?.length;
        await finishCapture(
          tx,
          command.runId,
          scope,
          saved ? "verified" : "unresolved",
          now,
          saved
            ? null
            : next.facts.length
              ? "The verified evidence did not change the Product."
              : "The listing did not independently verify Product facts.",
          !!writes?.some(({ field }) =>
            next.facts.some(
              (fact) => fact.field === field && fact.proof === "exact_variant",
            ),
          ),
        );
      }
      return { accepted: true, status: fallback ? "failed" : "completed" };
    }),
  );
}

function validCaptureLease(
  command: Command,
  grant: ActiveGrant,
  claimToken: string,
  now: Date,
) {
  return (
    command.piTaskId === PRODUCT_CAPTURE_COMMAND + command.id &&
    command.status === "claimed" &&
    command.claimToken === claimToken &&
    command.claimedByGrantId === grant.grantId &&
    command.claimExpiresAt !== null &&
    command.claimExpiresAt >= now &&
    command.expiresAt >= now
  );
}

async function settleCaptureCommand(
  tx: DrizzleTransaction,
  command: Command,
  status: "completed" | "failed" | "cancelled",
  now: Date,
  extra: Pick<
    Partial<Command>,
    "observation" | "errorCode" | "errorMessage"
  > = {},
) {
  await tx
    .update(browserAgentCommand)
    .set({
      status,
      completedAt: now,
      updatedAt: now,
      claimToken: null,
      claimExpiresAt: null,
      claimedByGrantId: null,
      ...extra,
    })
    .where(eq(browserAgentCommand.id, command.id));
}

async function finishUnresolved(
  tx: DrizzleTransaction,
  command: Command,
  scope: ProductCaptureInput,
  now: Date,
  detail: string,
): Promise<BrowserAgentCommandResultOut> {
  await settleCaptureCommand(tx, command, "failed", now, {
    errorMessage: detail,
  });
  await finishCapture(tx, command.runId, scope, "unresolved", now, detail);
  return { accepted: true, status: "failed" };
}

async function cancelProductCapture(
  tx: DrizzleTransaction,
  command: Command,
  scope: ProductCaptureInput | undefined,
  now: Date,
): Promise<BrowserAgentCommandResultOut> {
  await settleCaptureCommand(tx, command, "cancelled", now);
  if (scope)
    await finishCapture(
      tx,
      command.runId,
      scope,
      "stale_source",
      now,
      "Access or Product evidence changed before Capture returned.",
    );
  return { accepted: false, status: "cancelled" };
}

async function finishCapture(
  tx: DrizzleTransaction,
  id: RunId,
  scope: ProductCaptureInput,
  result: Result,
  now: Date,
  detail: string | null,
  exactVariant = false,
) {
  const outcome =
    result === "verified"
      ? exactVariant
        ? "verified"
        : "partially_verified"
      : result === "sign_in" || result === "challenge" || result === "timeout"
        ? "temporarily_blocked"
        : "researched_with_gaps";
  await insertOperation(
    tx,
    {
      runId: id,
      operationId: "product-capture-target",
      kind: "target_outcome",
      state: "completed",
      inputFingerprint: scope.revision,
      result: runTargetOutcomeReceipt.parse({
        target: {
          entityKind: "product",
          entityId: scope.productId,
          workKey: CAPTURE_PRODUCT_KIND,
          state: result === "verified" ? "completed" : "unresolved",
          outcome,
          warning: detail,
          diff: null,
          completedAt: now.toISOString(),
          targetFingerprint: scope.revision,
          evidenceFingerprint: scope.evidenceKey,
        },
      }),
    },
    { ifAbsent: true },
  );
  await tx
    .update(run)
    .set({
      status: runStatus.enum.completed,
      input: { ...scope, result },
      endedAt: now,
      updatedAt: now,
      dispatchError: detail,
    })
    .where(and(eq(run.id, id), eq(run.status, runStatus.enum.running)));
  await recordChange(databaseForTransaction(tx), {
    kind: "source",
    categories: ["run"],
    ringFromBackground: true,
  });
}

/** Scoped display for Capture. Private order/history destinations never
 * become popup steps that a member could accidentally share. */
export async function readProductCaptureStatus(
  db: Database,
  grant: ActiveGrant,
  shortcode: string,
): Promise<BrowserRunStatusOut | null> {
  const [row] = await repositoryQueries(db)
    .select({
      shortcode: run.shortcode,
      id: run.id,
      input: run.input,
      status: run.status,
      detail: run.dispatchError,
    })
    .from(run)
    .where(and(LIVE, memberScope(grant), eq(run.shortcode, shortcode)));
  const scope = productCaptureInput.safeParse(row?.input).data;
  if (!row || !scope) return null;
  if (
    row.status !== "running" &&
    row.status !== "completed" &&
    row.status !== "failed" &&
    row.status !== "cancelled"
  )
    return null;
  return {
    runShortcode: parseShortcodeFor("run", row.shortcode),
    runUrl: `/runs/${row.shortcode}`,
    status: row.status,
    stage: row.status === "running" ? "Reading store evidence" : null,
    summary: row.detail ?? SUMMARY,
    steps: [],
    pendingIntervention:
      productCaptureCanResume(scope, grant) &&
      row.id ===
        (await latestProductCaptureStoreStop(db, grant.member, scope.vendorId))
          ?.id
        ? {
            kind: scope.result === "challenge" ? "captcha" : "sign_in",
            prompt: "Sign in at the store if you want Cubby to continue.",
            interventionId: scope.visit.id,
            taskId: scope.visit.id,
            openUrl: null,
          }
        : null,
  };
}

function productCaptureCanResume(
  scope: ProductCaptureInput,
  grant: ActiveGrant,
) {
  return (
    grant.unattended &&
    scope.targetGrantId === grant.grantId &&
    !scope.resumeRequestedAt &&
    !scope.resumeDismissed &&
    (scope.result === "sign_in" || scope.result === "challenge")
  );
}

/** The sign-in tab only requests one fresh proof. It cannot name a new page
 * or stand in for the actual order and account proof. */
export async function respondProductCaptureIntervention(
  db: Database,
  grant: ActiveGrant,
  shortcode: string,
  input: BrowserRunInterventionInput,
  chrome: boolean,
  now = new Date(),
): Promise<BrowserRunInterventionOut | null> {
  const result = await withMoneyLock(db, (locked) =>
    withTransaction(locked, async (tx) => {
      const current = databaseForTransaction(tx);
      const live =
        chrome && !(await lockLiveGrant(current, grant.member, grant.grantId));
      const [row] = await tx
        .select({ id: run.id, input: run.input })
        .from(run)
        .where(and(LIVE, memberScope(grant), eq(run.shortcode, shortcode)))
        .for("no key update");
      if (!row) return null;
      const scope = productCaptureInput.safeParse(row.input).data;
      const accepted = { accepted: false, action: input.action };
      if (
        !live ||
        !scope ||
        !productCaptureCanResume(scope, grant) ||
        scope.visit.id !== input.interventionId ||
        scope.visit.id !== input.taskId ||
        !(await unattendedEnabled(current, grant.member.ledgerPartyId)) ||
        row.id !==
          (
            await latestProductCaptureStoreStop(
              current,
              grant.member,
              scope.vendorId,
            )
          )?.id
      )
        return accepted;
      await tx
        .update(run)
        .set({
          input: {
            ...scope,
            ...(input.action === "continue"
              ? { resumeRequestedAt: now.toISOString() }
              : { resumeDismissed: true as const }),
          },
          updatedAt: now,
        })
        .where(eq(run.id, row.id));
      return { ...accepted, accepted: true };
    }),
  );
  if (result?.accepted && input.action === "continue")
    await admitProductCaptureResearch(db, grant, now);
  return result;
}
