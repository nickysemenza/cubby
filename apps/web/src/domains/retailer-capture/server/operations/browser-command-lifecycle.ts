import {
  browserEvidenceRef,
  browserPageReference,
  BROWSER_COMMAND_LEASE_MS,
  browserPageLimit,
  BROWSER_COMMAND_TTL_MS,
  browserAgentCommandResultInput,
  browserCommandStatus,
  purchaseRepairRunInput,
  UNATTENDED_LISTING_LIMIT,
  type PurchaseRepairRunInput,
  type BrowserAgentCommandClaimOut,
  type BrowserCommandObservation,
  type BrowserAgentCommandResultInput,
  type BrowserAgentCommandResultOut,
} from "@cubby/schemas/browser-repair";
import {
  parseEntityId,
  parseShortcodeFor,
  type LedgerPartyId,
  type PurchaseId,
  type RunId,
} from "@cubby/schemas/identifiers";
import { importRunAgentIdentity } from "@cubby/schemas/import-run-agent";
import {
  productCaptureInput,
  productResearchRedirectOrigin,
} from "@cubby/schemas/product-capture-research";
import {
  enqueueBrowserCommandInput,
  readBrowserCommandInput,
} from "@cubby/schemas/purchase-agent-services";
import { runPurpose, runStatus, runTrigger } from "@cubby/schemas/run-fields";
import {
  browserHostMatchesDomain,
  normalizeBrowserDomain,
} from "@cubby/schemas/values/browser-domains";
import { browserOrderKey } from "@cubby/schemas/values/browser-order";
import { verifiedPageUrl } from "@cubby/schemas/values/safe-page-url";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { purchaseOrderUrl } from "@cubby/schemas/vendor";
import {
  and,
  asc,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  ne,
  not,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { z } from "zod";

import { releaseUnusedBrowserUploads } from "~/domains/image/server/repo/image-storage";
import { itemizedByRun } from "~/domains/purchase-money/server/repo/purchase-itemization";
import { scheduleCoordinatorExecution } from "~/domains/run/server/repo/run-control";
import { insertOperation } from "~/domains/run/server/repo/run-operation";
import {
  getPurchaseImportRunAgentNamespace,
  runCoordinator,
} from "~/server/cf-env";
import type { Database } from "~/server/db";
import {
  browserAgentCommand,
  browserCompanionGrant,
  browserOrderLocator,
} from "~/server/db/browser-companion-schema";
import { notifyCaptureCommands } from "~/server/db/freshness/client";
import {
  boundTransaction,
  runAfterCommit,
  databaseForTransaction,
  withTransaction,
  withTransactionOn,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { outer } from "~/server/db/helpers/related";
import { withMoneyLock } from "~/server/db/money-lock";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  expense,
  product,
  purchase,
  run as runTable,
  runOperation,
  vendor,
} from "~/server/db/schema";
import { productHasDisplayableImageSql } from "~/server/entity-kernel/repo/image-media-sql";
import { quietHoursEndAt } from "~/server/machinery/cron-gate/policy";
import { createLogger } from "~/server/observability/log";

import {
  isForbiddenBrowserHost,
  isMemberCommand,
  SEED_COMMAND,
  vendorDomainsOf,
} from "../policy/browser-policy";
import { holdsManyStores } from "../policy/domain-scope";
import { foldTitle, orderItemEvidence } from "../policy/order-item-evidence";
import { provenCard, provesTotal } from "../policy/printed-order";
import {
  isHistoryPage,
  isUnattended,
  isUnattendedListing,
  unattendedListing,
  unattendedPage,
} from "../policy/unattended-repair";
import {
  type CaptureMember,
  lockLiveGrant,
  withGrantFence,
} from "../repo/grants";
import { searchedPage, searchInput, searchStopped } from "../repo/history-walk";
import { orderListings } from "../repo/order-listings";
import { repairProductSources } from "../repo/product-evidence";
import {
  currentRepairTarget,
  memberOwnsPurchase,
  purchaseWindow,
} from "../repo/purchase-scope";
import { mayContinue, mayOpen } from "../repo/repair-admission";
import {
  completedObservations,
  currentReceiptStart,
} from "../repo/repair-receipt";
import { BROWSER_AWAY } from "../repo/repair-retry";
import { repairLeftWork } from "../repo/repair-writes";
import { resolveStoreVendor } from "../repo/store-resolver";
import type { ActiveGrant } from "./capture-endpoint";
import {
  PRODUCT_CAPTURE_COMMAND,
  hasPendingProductCapture,
  isProductCaptureCommand,
  productCaptureClaimAllowed,
  reportProductCaptureCommand,
} from "./product-capture-research";

/**
 * Validates and normalizes a browser page URL using Cubby's canonical
 * `verifiedPageUrl` policy (rejecting redirect paths, encoded action paths,
 * action query values, credentials, ports, non-allowlisted params, and emails)
 * plus Cubby's forbidden-host guard.
 */
export function parseVerifiedBrowserUrl(
  raw: string | null | undefined,
): URL | null {
  if (!raw) return null;
  const verified = verifiedPageUrl(raw);
  if (!verified) return null;
  const parsed = new URL(verified);
  if (isForbiddenBrowserHost(parsed.hostname)) return null;
  return parsed;
}

export function isOriginAllowedForRun(
  host: string,
  allowedOrigins: readonly string[],
): boolean {
  const normalized = normalizeBrowserDomain(host);
  if (!normalized || isForbiddenBrowserHost(normalized)) return false;
  return allowedOrigins.some(
    (domain) => domain !== "*" && browserHostMatchesDomain(normalized, domain),
  );
}

export function scopeObservationLinks(
  observation: BrowserCommandObservation,
  allowedOrigins: readonly string[],
): BrowserCommandObservation {
  const byRef = new Map<string, URL[]>();
  const duplicateRefs = new Set<string>();
  for (const link of observation.links) {
    const parsed = parseVerifiedBrowserUrl(link.href);
    if (byRef.has(link.ref)) duplicateRefs.add(link.ref);
    else byRef.set(link.ref, []);
    if (parsed) byRef.get(link.ref)!.push(parsed);
  }
  const allowed = new Map<string, string>();
  const sanitizedLinks = observation.links.flatMap((link) => {
    const parsed = byRef.get(link.ref)?.[0];
    if (
      duplicateRefs.has(link.ref) ||
      !parsed ||
      !isOriginAllowedForRun(parsed.hostname, allowedOrigins)
    )
      return [];
    allowed.set(link.ref, parsed.href);
    return [{ ...link, href: parsed.href }];
  });

  // Filtering a rival destination out of scope must not turn the remaining
  // link into proof. Null marks a conflict even if a later row repeats it.
  const destination = new Map<string, string | null>();
  const owner = new Map<string, string | null>();
  for (const row of observation.visibleOrders ?? []) {
    const key = browserOrderKey(row.orderId);
    const href = allowed.get(row.linkRef);
    if (!key || !href) {
      destination.set(key, null);
      for (const url of byRef.get(row.linkRef) ?? []) owner.set(url.href, null);
      continue;
    }
    destination.set(
      key,
      destination.has(key) && destination.get(key) !== href ? null : href,
    );
    owner.set(href, owner.has(href) && owner.get(href) !== key ? null : key);
  }
  const sanitizedVisibleOrders = observation.visibleOrders?.flatMap(
    ({ orderId, linkRef }) => {
      const key = browserOrderKey(orderId);
      const href = allowed.get(linkRef);
      return href !== undefined &&
        destination.get(key) === href &&
        owner.get(href) === key
        ? [{ orderId, linkRef }]
        : [];
    },
  );
  return {
    ...observation,
    links: sanitizedLinks,
    // A removed link or card can change the apparent owner of every later photo.
    ...((observation.positions || observation.collapsedRefs) &&
    (sanitizedLinks.length !== observation.links.length ||
      sanitizedVisibleOrders?.length !== observation.visibleOrders?.length)
      ? { positions: undefined, collapsedRefs: undefined }
      : {}),
    ...(sanitizedVisibleOrders
      ? { visibleOrders: sanitizedVisibleOrders }
      : {}),
  };
}

type BrowserTarget = {
  input: PurchaseRepairRunInput;
  member: CaptureMember;
};

const releasePictures = (
  db: Database,
  { member, grantId }: ActiveGrant,
  { images }: BrowserCommandObservation,
) =>
  releaseUnusedBrowserUploads(
    db,
    { ...member, grantId },
    images.flatMap((image) => image.stagedMediaKey ?? []),
  ).catch(() => {
    // SILENT: the daily cleanup deletes what is left here.
  });

// A detail URL seen on a history page can name an order outside the
// requested dates. Revisit and redirect paths must honor that binding too.
// A new link still needs its own origin and observation checks.
async function orderBindings(
  db: Database,
  { input, member }: BrowserTarget,
  urls: string[],
) {
  if (
    input.targetKind === "product" ||
    input.targetKind === "saved_page" ||
    input.targetKind === "investigation"
  )
    return new Map<string, boolean>();
  // An initial URL can itself be a saved locator. Check its current vendor
  // before letting the Run's original start URL authorize another visit.
  const account = input.targetKind === "vendor_account";
  const bindings = await repositoryQueries(db)
    .select({
      url: browserOrderLocator.detailUrl,
      allowed: sql<boolean>`bool_and(coalesce(${and(
        eq(purchase.vendorId, browserOrderLocator.vendorId),
        account
          ? and(
              eq(
                purchase.vendorAccountId,
                parseEntityId("vendorAccount", input.vendorAccountId),
              ),
              eq(purchase.vendorId, parseEntityId("vendor", input.vendorId)),
              purchaseWindow(input.reconciliation),
            )
          : undefined,
        memberOwnsPurchase(member),
        notDeleted(purchase),
      )},false))`,
    })
    .from(browserOrderLocator)
    .leftJoin(purchase, eq(purchase.id, browserOrderLocator.purchaseId))
    .where(
      and(
        eq(browserOrderLocator.ledgerPartyId, member.ledgerPartyId),
        account
          ? isNotNull(browserOrderLocator.purchaseId)
          : eq(
              browserOrderLocator.purchaseId,
              parseEntityId("purchase", input.purchaseId),
            ),
        inArray(browserOrderLocator.detailUrl, urls),
      ),
    )
    .groupBy(browserOrderLocator.detailUrl);
  const result = new Map(bindings.map(({ url, allowed }) => [url, allowed]));
  if (
    !account &&
    input.receiptStart &&
    urls.includes(input.receiptStart.url) &&
    !result.has(input.receiptStart.url)
  ) {
    result.set(
      input.receiptStart.url,
      await currentReceiptStart(
        db,
        member,
        input.purchaseId,
        input.receiptStart,
      ),
    );
  }
  return result;
}

export async function orderBinding(
  db: Database,
  target: BrowserTarget,
  url: string,
) {
  return (await orderBindings(db, target, [url])).get(url) ?? null;
}

// A bookmark can shorten a visit to an already approved storefront. It
// cannot authorize a new origin, an order query or a different account.
export const accountSiteColumns = {
  website: vendor.website,
  browserDomains: vendor.browserDomains,
  history: sql<string | null>`${vendor.agentHints}->>'ordersListUrl'`,
  orderUrlTemplate: vendor.orderUrlTemplate,
};

export function historyBookmark(
  site: { website: string | null; history: string | null } | undefined,
) {
  const home = parseVerifiedBrowserUrl(site?.website);
  const bookmark = site?.history;
  if (!home || !bookmark || bookmark.length > 2048 || /[?#]/u.test(bookmark))
    return null;
  const page = parseVerifiedBrowserUrl(bookmark);
  return page && page.origin === home.origin ? page.href : null;
}

// The first is where a purchase repair without a page starts to look.
export function startPages(
  site?: Parameters<typeof vendorDomainsOf>[0] & { history: string | null },
  reader?: "private_run" | "saved",
) {
  const home = parseVerifiedBrowserUrl(site?.website);
  const page = reader !== "saved" && parseVerifiedBrowserUrl(site?.history);
  if (!site || !home) return [];
  return page &&
    !/[?#]/u.test(page.href) &&
    isOriginAllowedForRun(page.hostname, vendorDomainsOf(site))
    ? [page.href, home.href]
    : [home.href];
}

/**
 * Where a repair looks first: the page saved for its order, else the address
 * the store's template gives its number, if that is on the store's own domains.
 * A Run nobody asked for guesses none.
 */
export function orderStartPage(
  saved: ReadonlyMap<PurchaseId, string>,
  site:
    | (Parameters<typeof vendorDomainsOf>[0] & {
        orderUrlTemplate: string | null;
      })
    | undefined,
  target: { id: PurchaseId; orderId: string | null },
  options?: { scheduled?: object },
) {
  const page = parseVerifiedBrowserUrl(saved.get(target.id));
  if (page || !site || options?.scheduled) return page;
  const own = parseVerifiedBrowserUrl(purchaseOrderUrl({ ...site, ...target }));
  return own && isOriginAllowedForRun(own.hostname, vendorDomainsOf(site))
    ? own
    : null;
}

export async function accountStartPage(
  db: Database,
  target: BrowserTarget,
  site: Parameters<typeof historyBookmark>[0],
  savedOrderUrls: readonly string[],
) {
  const url = historyBookmark(site);
  // Even an eligible individual order is not the account's history index.
  if (url && (await orderBinding(db, target, url)) === null) return url;
  // One saved detail can lead back to history without spending a read on
  // the storefront. Preserve more specific starts and never guess a path.
  const home = parseVerifiedBrowserUrl(site?.website);
  if (!home || home.href !== home.origin + "/") return null;
  const details = savedOrderUrls.filter(
    (candidate) => candidate.startsWith(home.href) && candidate !== home.href,
  );
  if (!details.length) return null;
  const bindings = await orderBindings(db, target, details);
  return details.find((detail) => bindings.get(detail)) ?? null;
}

// Apply the same decision on enqueue, lease and report. Stored URLs and
// links were normalized before publication. Query the exact evidence without
// transferring earlier page text, tables or images to the Worker.
export async function commandStillAllowed(
  db: Database,
  target: VisitTarget,
  command: BrowserVisit,
): Promise<boolean> {
  return (await authorizedVisitKind(db, target, command)) !== null;
}

type VisitTarget = BrowserTarget & { run: { trigger: string | null } };
type BrowserVisit = Pick<
  typeof browserAgentCommand.$inferSelect,
  "runId" | "generation" | "kind" | "url"
>;

// A copied link can be a standalone start or need an observed parent.
// Resolve both routes against one binding. Every subsequent visit, claim
// and delivery still checks the current binding independently.
async function authorizedVisitKind(
  db: Database,
  target: VisitTarget,
  command: BrowserVisit & { preferStart?: boolean },
  visited = new Set<string>(),
  parentBinding?: boolean | null,
): Promise<BrowserVisit["kind"] | null> {
  if (isUnattended(target.run)) return unattendedVisitKind(db, target, command);
  const { runId, generation, kind, url } = command;
  if (target.input.targetKind === "investigation") return null;
  // The page the member's browser saved, and no way on from it.
  if (target.input.targetKind === "saved_page")
    return kind === "read" && url === target.input.initialUrl ? kind : null;
  const preferStart = kind === "follow" && command.preferStart;
  // Completed rereads can cite themselves and pages can link to each other.
  // Each kind and URL needs just one live path back to an authorized start.
  const key = kind + ":" + url;
  if (visited.has(key)) return null;
  visited.add(key);
  if (parentBinding === false) return null;
  if (kind !== "follow" || preferStart) {
    const bound =
      parentBinding === undefined
        ? await orderBinding(db, target, url)
        : parentBinding;
    if (bound === false) return null;
    const start = preferStart ? "read" : kind;
    if (bound || (await collectAuthorizedStartUrls(db, target, url)).has(url))
      return start;
    const input = target.input;
    if (input.targetKind !== "product") {
      const scope =
        input.targetKind !== "vendor_account"
          ? eq(purchase.id, parseEntityId("purchase", input.purchaseId))
          : and(
              eq(purchase.vendorId, parseEntityId("vendor", input.vendorId)),
              eq(
                purchase.vendorAccountId,
                parseEntityId("vendorAccount", input.vendorAccountId),
              ),
              purchaseWindow(input.reconciliation),
            )!;
      if ((await orderListings(db, target.member, scope, url)).size)
        return start;
    }
    if (kind === "read") return null;
  }
  const observation = browserAgentCommand.observation;
  const parents = await repositoryQueries(db)
    .select({
      kind: browserAgentCommand.kind,
      url: browserAgentCommand.url,
      finalUrl: sql<string>`${observation}->>'finalUrl'`,
    })
    .from(browserAgentCommand)
    .where(
      and(
        eq(browserAgentCommand.runId, runId),
        eq(browserAgentCommand.generation, generation),
        eq(browserAgentCommand.status, "completed"),
        isNotNull(observation),
        kind === "follow"
          ? sql`${observation}->'links' @> ${JSON.stringify([{ href: url }])}::jsonb`
          : or(
              eq(browserAgentCommand.url, url),
              sql`${observation}->>'finalUrl' = ${url}`,
            ),
      ),
    );
  if (!parents.length) return null;
  // Check the link and its possible sources in one snapshot. A redirect
  // outside the selection disqualifies only that source. Never reuse this
  // proof across visits, claims or deliveries.
  const urls = new Set([url]);
  for (const parent of parents) {
    urls.add(parent.url);
    urls.add(parent.finalUrl);
  }
  const bindings = await orderBindings(db, target, [...urls]);
  if (bindings.get(url) === false) return null;
  for (const parent of parents) {
    if (bindings.get(parent.finalUrl) === false) continue;
    if (
      await authorizedVisitKind(
        db,
        target,
        { runId, generation, kind: parent.kind, url: parent.url },
        visited,
        bindings.get(parent.url) ?? null,
      )
    )
      return kind;
  }
  return null;
}

/** The folded titles of the items recorded on a Run's one purchase. */
async function purchaseItems(db: Database, purchaseId: PurchaseId) {
  const rows = await repositoryQueries(db)
    .select({ name: expense.name })
    .from(expense)
    .where(
      and(
        eq(expense.purchaseId, purchaseId),
        eq(expense.lineKind, "principal"),
        eq(expense.lineBasis, "item_line"),
        notDeleted(expense),
      ),
    );
  return new Set(rows.map(({ name }) => foldTitle(name)));
}

/**
 * Whether a page is the listing of an item without a photo: this dispatch saved
 * the items, and its proven order page links that title there alone, on the
 * same store, where no listing asked for a sign-in or a check. One it read
 * stays readable once the photo is saved.
 */
async function isMissingPhoto(
  db: Database,
  { input, member }: VisitTarget,
  { runId, generation, url }: Omit<BrowserVisit, "kind">,
) {
  if (!("admission" in input && input.targetGrantId)) return false;
  const read = await completedObservations(db, runId, generation);
  if (read.some((page) => page.url === url)) return true;
  const pages = read.filter((page) => page.url === input.initialUrl);
  const proof = input.admission?.confirmation ? provesTotal : provenCard;
  const lines = await repositoryQueries(db)
    .select({
      name: expense.name,
      total: purchase.statedTotal,
      vendorId: purchase.vendorId,
      lacksPhoto: sql<boolean>`${expense.productId} IS NOT NULL
        AND NOT ${productHasDisplayableImageSql(expense.productId)}`,
    })
    .from(expense)
    .innerJoin(purchase, eq(purchase.id, expense.purchaseId))
    .where(
      and(
        eq(purchase.id, parseEntityId("purchase", input.purchaseId)),
        itemizedByRun(purchase.id, runId, generation),
        eq(expense.lineKind, "principal"),
        notDeleted(expense),
      ),
    );
  const item = lines.find(({ name, lacksPhoto }, at) => {
    const others = lines.toSpliced(at, 1).map((line) => line.name);
    return (
      lacksPhoto &&
      pages.some(
        (page) =>
          orderItemEvidence(page, pages, name, others).ownListing === url,
      )
    );
  });
  if (!item || !proof(pages, item.total)) return false;
  const store = await resolveStoreVendor(db, member, url);
  const browser = { grantId: input.targetGrantId, member };
  return (
    store.kind === "resolved" &&
    store.account !== null &&
    store.vendor.vendorIds.includes(item.vendorId) &&
    (await mayOpen(db, browser, store.account, true)) > 0
  );
}

/**
 * The Run's own order page, and no other but the listings {@link isMissingPhoto}
 * allows. Items it booked in an earlier
 * dispatch prove no login now, so there is nothing left to read it for. A
 * search for order numbers also opens its order history once the known order it
 * starts at has proved the login, and the history's pages that a page it read
 * links to.
 */
async function unattendedVisitKind(
  db: Database,
  target: VisitTarget,
  {
    runId,
    generation,
    kind,
    preferStart,
    url,
  }: Parameters<typeof authorizedVisitKind>[2],
): Promise<BrowserVisit["kind"] | null> {
  const { initialUrl } = target.input;
  if (
    (await orderBinding(db, target, url)) === false ||
    ("purchaseId" in target.input &&
      (await repositoryQueries(db).$count(
        purchase,
        and(
          eq(purchase.id, parseEntityId("purchase", target.input.purchaseId)),
          itemizedByRun(purchase.id, runId),
          not(itemizedByRun(purchase.id, runId, generation)),
        ),
      )))
  )
    return null;
  const walk = searchInput(target.input);
  if (walk && (await searchStopped(db, runId))) return null;
  const start = kind === "follow" ? (preferStart ? "read" : null) : kind;
  if (initialUrl === url && start) return start;
  if (isUnattendedListing(target.run, target.input, url))
    return kind !== "reread" &&
      (await isMissingPhoto(db, target, { runId, generation, url }))
      ? kind
      : null;
  const history = walk?.search.history;
  if (!history || !initialUrl) return null;
  const read = (which: SQL) =>
    repositoryQueries(db).$count(
      browserAgentCommand,
      and(
        eq(browserAgentCommand.runId, runId),
        eq(browserAgentCommand.generation, generation),
        eq(browserAgentCommand.status, "completed"),
        which,
      ),
    );
  if (!(await read(eq(browserAgentCommand.url, initialUrl)))) return null;
  if (history === url && start) return start;
  return kind === "follow" &&
    isHistoryPage(url, history) &&
    (await read(
      sql`${browserAgentCommand.observation}->'links' @> ${JSON.stringify([{ href: url }])}::jsonb`,
    ))
    ? kind
    : null;
}

const inQuietHours = (run: VisitTarget["run"], now: Date) =>
  isUnattended(run) && quietHoursEndAt(now.getTime()) !== null;

async function collectAuthorizedStartUrls(
  db: Database,
  loaded: BrowserTarget,
  requestedUrl: string,
): Promise<Set<string>> {
  const urls = new Set<string>();
  const add = (raw: string | null | undefined) => {
    const parsed = parseVerifiedBrowserUrl(raw);
    if (parsed) urls.add(parsed.toString());
  };
  if (
    loaded.input.targetKind !== "vendor_account" ||
    !(loaded.input.reconciliation?.from || loaded.input.reconciliation?.to)
  )
    add(loaded.input.initialUrl);
  if (urls.has(requestedUrl)) return urls;

  const q = repositoryQueries(db);
  if (loaded.input.targetKind === "vendor_account") {
    const vendorId = parseEntityId("vendor", loaded.input.vendorId);
    const [vendorRow] = await q
      .select(accountSiteColumns)
      .from(vendor)
      .where(and(eq(vendor.id, vendorId), notDeleted(vendor)))
      .limit(1);
    add(vendorRow?.website);
    add(historyBookmark(vendorRow));

    return urls;
  }

  if (
    loaded.input.targetKind === "saved_page" ||
    loaded.input.targetKind === "investigation"
  )
    return urls;
  if (loaded.input.targetKind === "product") {
    const productId = parseEntityId("product", loaded.input.productId);
    const [external, observed] = await repairProductSources(
      db,
      loaded.member.ledgerPartyId,
      productId,
      requestedUrl,
    );
    for (const row of external) add(row.url);
    for (const row of observed) add(row.url);
    return urls;
  }

  const purchaseId = parseEntityId("purchase", loaded.input.purchaseId);
  const [site] = await q
    .select(accountSiteColumns)
    .from(purchase)
    .innerJoin(vendor, eq(vendor.id, purchase.vendorId))
    .where(
      and(
        eq(purchase.id, purchaseId),
        memberOwnsPurchase(loaded.member),
        notDeleted(purchase),
        notDeleted(vendor),
      ),
    )
    .limit(1);
  startPages(site).forEach(add);
  return urls;
}

const STORE_SEARCH_MS = 90_000;

/**
 * When a repair without a start page has to stop looking for its order from the
 * store's orders page or website. Reading an order page ends the search and its limit.
 */
async function storeSearchEnds(
  db: Database,
  loaded: BrowserTarget,
  opened: {
    url: string;
    createdAt: Date;
    errorCode: string | null;
    kind: string | null;
  }[],
  request: { url: string; now: Date },
) {
  const { input } = loaded;
  if (
    !("purchaseId" in input) ||
    input.mode !== "repair" ||
    input.initialUrl ||
    input.receiptStart
  )
    return Infinity;
  const starts = await collectAuthorizedStartUrls(db, loaded, request.url);
  const start =
    opened.find(({ url }) => starts.has(url))?.createdAt ??
    (starts.has(request.url) && request.now);
  if (
    !start ||
    opened.some((page) => !starts.has(page.url) && page.kind === "order")
  )
    return Infinity;
  const isBlocked = opened.some(
    ({ errorCode }) =>
      errorCode === "login_required" || errorCode === "captcha",
  );
  return isBlocked ? 0 : start.getTime() + STORE_SEARCH_MS;
}

/**
 * Buffer a typed Pi signal on `PurchaseImportRunAgentHost` and wake the Run
 * actor so the signal is delivered inside `workPage(claim)` under a live
 * Run Pass claim — never bypassing the coordinator fence.
 */
export async function deliverPurchaseRepairSignal(input: {
  runId: RunId;
  signalKind: "browser_command" | "member_intervention";
  taskId: string;
  key: string;
  value: Record<string, unknown>;
}): Promise<{ ok: boolean; status: number; error?: string }> {
  const agents = getPurchaseImportRunAgentNamespace();
  if (!agents) return { ok: false, status: 503, error: "Agent unavailable" };
  const stub = runCoordinator(
    agents,
    importRunAgentIdentity(input.runId, "purchase_repair"),
  );
  const delays = [0, 150, 400];
  let last: { ok: boolean; status: number; error?: string } = {
    ok: false,
    status: 503,
    error: "Signal delivery failed",
  };
  for (const delayMs of delays) {
    if (delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
    try {
      const response = await stub.fetch(
        new Request("https://purchase-agent.internal/signal", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            signalKind: input.signalKind,
            taskId: input.taskId,
            key: input.key,
            value: input.value,
          }),
        }),
      );
      if (response.ok) return { ok: true, status: response.status };
      const body = (await response.json().catch(() => null)) as {
        error?: string;
      } | null;
      last = {
        ok: false,
        status: response.status,
        ...(body?.error ? { error: body.error } : {}),
      };
      // Permanent 4xx refusal: never retry.
      if (response.status >= 400 && response.status < 500) return last;
    } catch (error) {
      last = {
        ok: false,
        status: 503,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }
  return last;
}

async function boundBrowserGrant(
  db: Database,
  runId: RunId,
  generation: string,
) {
  const [bound] = await repositoryQueries(db)
    .select({ grantId: browserAgentCommand.targetGrantId })
    .from(browserAgentCommand)
    .where(
      and(
        eq(browserAgentCommand.runId, runId),
        eq(browserAgentCommand.generation, generation),
        isNotNull(browserAgentCommand.targetGrantId),
      ),
    )
    .limit(1);
  return bound?.grantId ?? null;
}

async function lockMemberCommands(db: Database, ledgerPartyId: LedgerPartyId) {
  await repositoryQueries(db).execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${"browser-agent-cmd:" + ledgerPartyId}::text, 0))`,
  );
}

export async function hasConnectedBrowserGrant(
  db: Database,
  member: CaptureMember,
): Promise<boolean> {
  const [grant] = await repositoryQueries(db)
    .select({ id: browserCompanionGrant.id })
    .from(browserCompanionGrant)
    .where(
      and(
        eq(browserCompanionGrant.userId, member.userId),
        eq(browserCompanionGrant.ledgerPartyId, member.ledgerPartyId),
        isNull(browserCompanionGrant.revokedAt),
        isNotNull(browserCompanionGrant.lastSeenAt),
      ),
    )
    .limit(1);
  return Boolean(grant);
}

/** A live repair Run as its member may see it, also once it may do no more. */
export async function loadRepairRun(db: Database, runId: RunId) {
  const [row] = await repositoryQueries(db)
    .select()
    .from(runTable)
    .where(
      and(
        eq(runTable.id, runId),
        eq(runTable.purpose, runPurpose.enum.purchase_repair),
        currentRepairTarget(),
        isNull(runTable.deletedAt),
        isNull(runTable.retiredAt),
      ),
    )
    .limit(1);
  if (!row) return null;
  const parsedInput = purchaseRepairRunInput.safeParse(row.input);
  if (!parsedInput.success) return null;
  if (!row.actorUserId || !row.ledgerPartyId) return null;
  const member = {
    userId: row.actorUserId,
    ledgerPartyId: row.ledgerPartyId,
  } satisfies CaptureMember;

  return { run: row, input: parsedInput.data, member };
}

/** A live repair Run that may still read, send, store and write. */
export async function loadActivePurchaseRepairRun(
  db: Database,
  runId: RunId,
  afterFirstRead?: () => void,
) {
  const loaded = await loadRepairRun(db, runId);
  afterFirstRead?.();
  return loaded && (await mayContinue(db, loaded)) ? loaded : null;
}

// ---- Pi -> Server browser command queue ----------------------------------

/** A claim always moves `updatedAt`, also one whose lease has lapsed since. */
const expiry = (away: string, slow: string) =>
  sql<string>`CASE WHEN ${browserAgentCommand.status} = ${browserCommandStatus.enum.pending}
    AND ${browserAgentCommand.updatedAt} = ${browserAgentCommand.createdAt} THEN ${away} ELSE ${slow} END`;

const expiredCommand = (now: Date) => ({
  status: "expired" as const,
  claimedByGrantId: null,
  claimToken: null,
  claimExpiresAt: null,
  errorCode: expiry(BROWSER_AWAY, "timeout"),
  errorMessage: expiry(
    "No browser picked this page up in time. The computer may be asleep, Chrome closed or Capture paused.",
    "Timed out waiting for Chrome to complete the page observation.",
  ),
  updatedAt: now,
  completedAt: now,
});

/** Whether the Run's last page met no browser and none that may take its next
 * one was heard from since. */
async function browserStillAway(tx: Database, runId: RunId, dispatch: string) {
  const command = browserAgentCommand;
  const [last] = await repositoryQueries(tx)
    .select({
      away: sql<boolean>`${command.errorCode} IS NOT DISTINCT FROM ${BROWSER_AWAY} AND NOT EXISTS (
        SELECT 1 FROM ${browserCompanionGrant} g
        WHERE g."userId" = ${outer(command.userId)} AND g."ledgerPartyId" = ${outer(command.ledgerPartyId)}
          AND g.id = coalesce(${outer(command.targetGrantId)}, g.id)
          AND g."revokedAt" IS NULL AND g."lastSeenAt" > ${outer(command.completedAt)})`,
    })
    .from(command)
    .where(and(eq(command.runId, runId), eq(command.generation, dispatch)))
    .orderBy(desc(command.createdAt), desc(command.id))
    .limit(1);
  return last?.away ?? false;
}

// A member polls the returned page reference. Pi also needs a durable wake
// address when it joins a visit initiated by another task or by a member.
const visitJoin = "browser.join";
const joinResult = z.object({ commandId: z.uuid(), taskId: z.string() });
export async function browserWaiters(db: Database, runId: RunId) {
  const rows = await repositoryQueries(db)
    .select({ result: runOperation.result })
    .from(runOperation)
    .where(
      and(
        eq(runOperation.runId, runId),
        eq(runOperation.kind, visitJoin),
        eq(runOperation.state, "completed"),
      ),
    );
  const waiters = new Map<string, Set<string>>();
  for (const row of rows) {
    const { commandId, taskId } = joinResult.parse(row.result);
    const tasks = waiters.get(commandId) ?? new Set<string>();
    tasks.add(taskId);
    waiters.set(commandId, tasks);
  }
  return (id: string, owner: string) => {
    const tasks = new Set(waiters.get(id));
    if (!isMemberCommand(owner)) tasks.add(owner);
    return [...tasks];
  };
}

function reusableObservation(
  command: typeof browserAgentCommand.$inferSelect | undefined,
  url: string,
) {
  const page = command?.observation;
  if (command?.status !== "completed" || !command.completedAt || !page) return;
  if (
    page.incomplete ||
    (page.truncated && command.piTaskId !== SEED_COMMAND) ||
    page.challenge.detected
  )
    return;
  if (page.finalUrl !== url) return;
  const cutoff = Date.now() - BROWSER_COMMAND_TTL_MS;
  if (!(
    command.completedAt.getTime() > cutoff &&
    Date.parse(page.observedAt) > cutoff
  ))
    return;
  return {
    status: "already_completed" as const,
    commandId: command.id,
    observation: page,
  };
}

/** What a repeated request gets: its own command's state, never a new visit. */
function repeatedCommand(
  existing: typeof browserAgentCommand.$inferSelect,
  taskId: string,
  input: z.output<typeof enqueueBrowserCommandInput>,
  url: string,
  allowedOrigins: Parameters<typeof scopeObservationLinks>[1],
) {
  if (
    existing.generation !== input.generation ||
    taskId !== input.piTaskId ||
    existing.url !== url ||
    existing.kind !== input.kind
  )
    return {
      status: "refused" as const,
      reason: "Command identity has changed.",
    };
  if (existing.status === "completed" && existing.observation) {
    return {
      status: "already_completed" as const,
      commandId: existing.id,
      observation: scopeObservationLinks(existing.observation, allowedOrigins),
    };
  }
  if (
    existing.status === "failed" ||
    existing.status === "expired" ||
    existing.status === "cancelled"
  ) {
    return {
      status: "already_failed" as const,
      commandId: existing.id,
      url: existing.url,
      errorCode: existing.errorCode ?? existing.status,
      errorMessage:
        existing.errorMessage ?? `Browser command ${existing.status}.`,
    };
  }
  return {
    status: "queued" as const,
    commandId: existing.id,
    url: existing.url,
    expiresAt: existing.expiresAt.toISOString(),
  };
}

/** The page a Pi task queued or joined. */
async function commandOfTask(
  tx: Database,
  run: { runId: RunId; generation: string },
  taskId: string,
) {
  const [own] = await repositoryQueries(tx)
    .select({ id: browserAgentCommand.id })
    .from(browserAgentCommand)
    .where(
      and(
        eq(browserAgentCommand.runId, run.runId),
        eq(browserAgentCommand.generation, run.generation),
        eq(browserAgentCommand.piTaskId, taskId),
      ),
    );
  if (own) return own.id;
  const [joined] = await repositoryQueries(tx)
    .select({ result: runOperation.result })
    .from(runOperation)
    .where(
      and(
        eq(runOperation.runId, run.runId),
        eq(runOperation.kind, visitJoin),
        sql`${runOperation.result}->>'taskId' = ${taskId}`,
      ),
    )
    .orderBy(desc(runOperation.createdAt))
    .limit(1);
  return joined && joinResult.parse(joined.result).commandId;
}

/**
 * Whether the page a queued one follows was read. Pi asked for the queued one
 * before it knew, so anything else than a page of the store ends it there.
 */
async function pageBefore(
  tx: Database,
  after: string | null | undefined,
  hold = false,
): Promise<"open" | "read" | "unread"> {
  if (!after) return "read";
  const page = repositoryQueries(tx)
    .select({
      status: browserAgentCommand.status,
      stopped: sql<boolean>`coalesce(${browserAgentCommand.observation}->'challenge'->>'detected' = 'true', false)`,
    })
    .from(browserAgentCommand)
    .where(eq(browserAgentCommand.id, after));
  // Held, it cannot end between this answer and what the caller writes on it.
  const [found] = await (hold ? page.for("share") : page);
  if (found?.status === "pending" || found?.status === "claimed") return "open";
  return found?.status === "completed" && !found.stopped ? "read" : "unread";
}

/** Removes the pages that never opened, as `after` ended without being read. */
const dropFollowers = (db: Database, after: string) =>
  repositoryQueries(db)
    .delete(browserAgentCommand)
    .where(
      and(
        eq(browserAgentCommand.afterCommandId, after),
        inArray(browserAgentCommand.status, ["pending", "expired"]),
      ),
    );

export async function enqueueBrowserCommand(
  db: Database,
  runId: RunId,
  rawInput: z.input<typeof enqueueBrowserCommandInput>,
  /** Pi's grant check. A member's own request needs none. */
  authorize?: (tx: Database) => Promise<void>,
) {
  const input = enqueueBrowserCommandInput.parse(rawInput);
  const loaded = await loadRepairRun(db, runId);
  if (!loaded || loaded.run.status !== "running") {
    return { status: "refused" as const, reason: "Run is no longer active." };
  }
  if (loaded.run.dispatchEventId !== input.generation) {
    return {
      status: "refused" as const,
      reason: "Run generation has advanced; this command is stale.",
    };
  }
  if (loaded.input.targetKind === "investigation")
    return {
      status: "refused" as const,
      reason: "No Chrome origin is authorized for this target.",
    };
  if (loaded.input.targetKind === "saved_page")
    return {
      status: "refused" as const,
      reason:
        "This Run works from the page the member's browser saved. It opens no page.",
    };
  const parsedUrl = parseVerifiedBrowserUrl(input.url);
  if (!parsedUrl) {
    return {
      status: "refused" as const,
      reason:
        "URL failed Cubby's verifiedPageUrl safety policy (only safe read-only HTTPS page URLs are allowed).",
    };
  }
  if (!isOriginAllowedForRun(parsedUrl.hostname, loaded.input.allowedOrigins)) {
    return {
      status: "refused" as const,
      reason: `Host ${parsedUrl.hostname} is outside this Purchase's approved origins.`,
    };
  }
  const kind = await authorizedVisitKind(db, loaded, {
    runId,
    generation: input.generation,
    kind: input.kind,
    preferStart: input.preferStart,
    url: parsedUrl.href,
  });
  if (!kind) {
    const reasons = {
      read: "browser_read requires an authorized starting URL in the current selection. Use browser_follow for observed links.",
      follow:
        "browser_follow requires a verified link observed in this Run and within the current selection.",
      reread:
        "browser_reread requires an authorized starting URL or a previously visited page within the current selection.",
    };
    return { status: "refused" as const, reason: reasons[input.kind] };
  }

  input.kind = kind;
  const memberRequest = isMemberCommand(input.piTaskId);
  const operationId = "browser-join:" + input.commandId;
  return withTransaction(db, async (tx) => {
    // Match the member path's lock order before a possible ledger insert.
    const [active] = await tx
      .select({ id: runTable.id })
      .from(runTable)
      .where(
        and(
          eq(runTable.id, runId),
          eq(runTable.status, "running"),
          eq(runTable.dispatchEventId, input.generation),
          isNull(runTable.retiredAt),
        ),
      )
      .for("no key update");
    if (!active)
      return {
        status: "refused" as const,
        reason: "Run generation is no longer active.",
      };
    await authorize?.(databaseForTransaction(tx));
    if (
      loaded.input.targetGrantId &&
      (await lockLiveGrant(
        databaseForTransaction(tx),
        loaded.member,
        loaded.input.targetGrantId,
      ))
    ) {
      return {
        status: "refused" as const,
        reason: "This browser is no longer connected to this member.",
      };
    }
    await lockMemberCommands(
      databaseForTransaction(tx),
      loaded.member.ledgerPartyId,
    );
    const refused = {
      status: "refused" as const,
      reason:
        "Runs that Cubby starts by itself are stopped, outside their hours or no longer fit this purchase.",
    };
    // Before any replay: a stop also withholds what was already read.
    if (!(await mayContinue(databaseForTransaction(tx), loaded)))
      return refused;
    const [receipt] = memberRequest
      ? []
      : await tx
          .select({ result: runOperation.result })
          .from(runOperation)
          .where(
            and(
              eq(runOperation.runId, runId),
              eq(runOperation.operationId, operationId),
              eq(runOperation.kind, visitJoin),
            ),
          )
          .limit(1);
    const joined = receipt ? joinResult.parse(receipt.result) : null;
    const [existing] = await tx
      .select()
      .from(browserAgentCommand)
      .where(
        and(
          eq(browserAgentCommand.id, joined?.commandId ?? input.commandId),
          eq(browserAgentCommand.runId, runId),
        ),
      )
      .limit(1);

    if (joined && !existing)
      return {
        status: "refused" as const,
        reason: "The shared visit is no longer available.",
      };
    if (existing)
      return repeatedCommand(
        existing,
        joined?.taskId ?? existing.piTaskId,
        input,
        parsedUrl.href,
        loaded.input.allowedOrigins,
      );

    const own = databaseForTransaction(tx);
    const afterCommandId =
      input.after &&
      (await commandOfTask(
        own,
        { runId, generation: input.generation },
        input.after,
      ));
    if (
      input.after &&
      (!afterCommandId ||
        (await pageBefore(own, afterCommandId, true)) === "unread")
    )
      return {
        status: "refused" as const,
        reason: "Not opened: the page before it in this group was not read.",
      };

    const targetGrantId =
      loaded.input.targetGrantId ??
      (await boundBrowserGrant(
        databaseForTransaction(tx),
        runId,
        input.generation,
      ));
    // Recheck authority above even for cache hits. Never reach past a newer
    // failure, challenge or pending reread to return an older successful page.
    if (input.kind !== "reread") {
      const [latest] = await tx
        .select()
        .from(browserAgentCommand)
        .where(
          and(
            eq(browserAgentCommand.runId, runId),
            eq(browserAgentCommand.generation, input.generation),
            or(
              eq(browserAgentCommand.url, parsedUrl.href),
              sql`${browserAgentCommand.observation}->>'finalUrl' = ${parsedUrl.href}`,
            ),
          ),
        )
        .orderBy(
          desc(browserAgentCommand.createdAt),
          desc(browserAgentCommand.id),
        )
        .limit(1);
      const before = await pageBefore(own, latest?.afterCommandId, true);
      // One request that waits for no other page is reason enough to open it.
      const released = before === "open" && !input.after;
      if (
        latest &&
        (latest.status === "pending" || latest.status === "claimed") &&
        latest.expiresAt.getTime() > Date.now() &&
        latest.url === parsedUrl.href &&
        (before === "read" || released) &&
        latest.kind === input.kind &&
        latest.targetGrantId === targetGrantId &&
        latest.userId === loaded.member.userId &&
        latest.ledgerPartyId === loaded.member.ledgerPartyId
      ) {
        if (released) {
          await tx
            .update(browserAgentCommand)
            .set({ afterCommandId: null })
            .where(eq(browserAgentCommand.id, latest.id));
          await runAfterCommit(tx, () =>
            notifyCaptureCommands(
              loaded.member.userId,
              latest.id,
              latest.createdAt.getTime(),
            ),
          );
        }
        if (!memberRequest)
          await insertOperation(tx, {
            runId,
            operationId,
            kind: visitJoin,
            state: "completed",
            inputFingerprint: await sha256Hex(JSON.stringify(input)),
            result: { commandId: latest.id, taskId: input.piTaskId },
          });
        return {
          status: "queued" as const,
          commandId: latest.id,
          url: latest.url,
          expiresAt: latest.expiresAt.toISOString(),
        };
      }
      const hit = reusableObservation(latest, parsedUrl.href);
      if (
        hit &&
        latest &&
        (latest.url === parsedUrl.href ||
          (await deliverableObservation(databaseForTransaction(tx), latest)))
      )
        return {
          ...hit,
          observation: scopeObservationLinks(
            hit.observation,
            loaded.input.allowedOrigins,
          ),
        };
    }

    const opened = await tx
      .select({
        url: browserAgentCommand.url,
        createdAt: browserAgentCommand.createdAt,
        kind: sql<string | null>`${browserAgentCommand.observation}->>'kind'`,
        errorCode: browserAgentCommand.errorCode,
      })
      .from(browserAgentCommand)
      .where(eq(browserAgentCommand.runId, runId))
      .orderBy(asc(browserAgentCommand.createdAt));
    const listings = opened.filter(({ url }) =>
      isUnattendedListing(loaded.run, loaded.input, url),
    );
    if (
      isUnattendedListing(loaded.run, loaded.input, parsedUrl.href) &&
      (listings.length >= UNATTENDED_LISTING_LIMIT ||
        listings.some(({ url }) => url === parsedUrl.href))
    )
      return {
        status: "refused" as const,
        reason: `This Run opens at most ${UNATTENDED_LISTING_LIMIT} listings, each once. Report the Product without a cover as a finding.`,
      };
    const limit = browserPageLimit(loaded.input);
    if (opened.length >= limit) {
      return {
        status: "refused" as const,
        reason: `Observation limit (${limit}) reached for this Run.`,
      };
    }

    const now = new Date();
    if (inQuietHours(loaded.run, now)) return refused;
    // A Run that saved nothing yet may need this page, so it waits again.
    if (
      !memberRequest &&
      (await browserStillAway(own, runId, input.generation)) &&
      (await repairLeftWork(own, runId, input.generation, { asks: false }))
    )
      return {
        status: "refused" as const,
        reason:
          BROWSER_AWAY +
          ": this Run saved its changes and still has no browser. Request no more pages. Finish now, with a finding that the browser was away and this page is still open.",
      };
    const searchEnds = memberRequest
      ? Infinity
      : await storeSearchEnds(own, loaded, opened, {
          url: parsedUrl.href,
          now,
        });
    if (now.getTime() >= searchEnds)
      return {
        status: "refused" as const,
        reason:
          "The search for the order page is over: the store asked for a sign-in or a bot check, or it took too long. Request no more pages. Report which it was and what is still missing.",
      };
    const expiresAt = new Date(
      Math.min(now.getTime() + BROWSER_COMMAND_TTL_MS, searchEnds),
    );
    await tx.insert(browserAgentCommand).values({
      id: input.commandId,
      runId,
      ledgerPartyId: loaded.member.ledgerPartyId,
      userId: loaded.member.userId,
      generation: input.generation,
      piTaskId: input.piTaskId,
      kind: input.kind,
      url: parsedUrl.toString(),
      afterCommandId,
      expectedHost: parsedUrl.hostname.toLowerCase(),
      status: "pending",
      targetGrantId,
      expiresAt,
      createdAt: now,
      updatedAt: now,
    });

    await runAfterCommit(tx, () =>
      notifyCaptureCommands(
        loaded.member.userId,
        input.commandId,
        now.getTime(),
      ),
    );
    return {
      status: "queued" as const,
      commandId: input.commandId,
      url: parsedUrl.toString(),
      expiresAt: expiresAt.toISOString(),
    };
  });
}

// A parked command can wake after its account, generation or permissions
// changed. Apply the same checks to a durable replay and a fresh delivery.
export async function deliverableObservation(
  db: Database,
  row: BrowserVisit &
    Pick<
      typeof browserAgentCommand.$inferSelect,
      "targetGrantId" | "ledgerPartyId" | "userId" | "observation"
    >,
  current?: NonNullable<Awaited<ReturnType<typeof loadRepairRun>>>,
  forMember = false,
) {
  const loaded = current ?? (await loadRepairRun(db, row.runId));
  if (
    !loaded ||
    loaded.run.id !== row.runId ||
    // A member may still see what a Run they never started read.
    (loaded.run.status !== "running" &&
      !(forMember && isUnattended(loaded.run))) ||
    loaded.run.dispatchEventId !== row.generation ||
    loaded.member.userId !== row.userId ||
    loaded.member.ledgerPartyId !== row.ledgerPartyId
  )
    return null;
  const grantId = loaded.input.targetGrantId ?? row.targetGrantId;
  if (
    grantId &&
    (await withTransactionOn(boundTransaction(db) ?? db, (tx) =>
      lockLiveGrant(databaseForTransaction(tx), loaded.member, grantId),
    ))
  )
    return null;
  const page = await scopedObservation(db, row, loaded);
  // Last, so that nothing it proved can end before the page is handed over.
  if (
    !(await commandStillAllowed(db, loaded, row)) ||
    !(forMember || (await mayContinue(db, loaded)))
  )
    return null;
  return page;
}

/** A page as its member may use it now, whether or not its Run goes on. */
export async function scopedObservation(
  db: Database,
  row: Pick<typeof browserAgentCommand.$inferSelect, "url" | "observation">,
  loaded: NonNullable<Awaited<ReturnType<typeof loadRepairRun>>>,
) {
  if (!row.observation) return null;
  for (const raw of new Set([row.url, row.observation.finalUrl])) {
    const parsed = parseVerifiedBrowserUrl(raw);
    if (
      !parsed ||
      !isOriginAllowedForRun(parsed.hostname, loaded.input.allowedOrigins)
    )
      return null;
    if (
      raw !== row.url &&
      (await orderBinding(db, loaded, parsed.href)) === false
    )
      return null;
  }
  return scopeObservationLinks(row.observation, loaded.input.allowedOrigins);
}

// Never initiate navigation here. A newer command, even a failed reread,
// makes the original tab an unsafe starting point for a fresh investigation.
export async function readInitialBrowserPage(
  db: Database,
  runId: RunId,
  generation: string,
  url: string,
  savedPage = false,
) {
  const [latest] = await repositoryQueries(db)
    .select()
    .from(browserAgentCommand)
    .where(
      and(
        eq(browserAgentCommand.runId, runId),
        eq(browserAgentCommand.generation, generation),
      ),
    )
    .orderBy(desc(browserAgentCommand.createdAt), desc(browserAgentCommand.id))
    .limit(1);
  if (latest?.piTaskId !== SEED_COMMAND || latest.url !== url) return;
  // A saved page is the Run's evidence, however long the Run waited to start.
  if (!savedPage && !reusableObservation(latest, url)) return;
  const observation = await deliverableObservation(db, latest);
  if (!observation) return;
  return {
    evidenceRef: await browserEvidenceRef(latest.id),
    pageRef: await browserPageReference(latest.id),
    observation,
  };
}

/** A resumed Run has a new generation, and its saved page nowhere else to come
 * from, so the page moves along. No other page does. */
export async function carrySavedPage(
  db: Database,
  runId: RunId,
  generation: string,
) {
  await repositoryQueries(db)
    .update(browserAgentCommand)
    .set({ generation })
    .where(
      and(
        eq(browserAgentCommand.runId, runId),
        eq(browserAgentCommand.piTaskId, SEED_COMMAND),
        ne(browserAgentCommand.generation, generation),
        sql`EXISTS (SELECT 1 FROM ${runTable} WHERE ${runTable.id} = ${runId}
          AND ${runTable.dispatchEventId} = ${generation}
          AND ${runTable.status} = ${runStatus.enum.running}
          AND ${runTable.input}->>'targetKind' = ${"saved_page"})`,
      ),
    );
}

export async function readBrowserCommand(
  db: Database,
  runId: RunId,
  rawInput: z.input<typeof readBrowserCommandInput>,
  forMember = false,
) {
  const input = readBrowserCommandInput.parse(rawInput);
  let [row] = await repositoryQueries(db)
    .select()
    .from(browserAgentCommand)
    .where(
      and(
        eq(browserAgentCommand.id, input.commandId),
        eq(browserAgentCommand.runId, runId),
      ),
    )
    .limit(1);
  if (!row) {
    return {
      commandId: input.commandId,
      status: "expired" as const,
      url: null,
      observation: null,
      errorCode: "not_found",
      errorMessage: "Browser command was not found.",
    };
  }
  if (
    input.expireIfPending &&
    (row.status === "pending" || row.status === "claimed")
  ) {
    const now = new Date();
    let [latest] = await repositoryQueries(db)
      .update(browserAgentCommand)
      .set(expiredCommand(now))
      .where(
        and(
          eq(browserAgentCommand.id, row.id),
          inArray(browserAgentCommand.status, ["pending", "claimed"]),
        ),
      )
      .returning();
    // Concurrent settlement won the race; re-read and return the winner.
    if (!latest)
      [latest] = await repositoryQueries(db)
        .select()
        .from(browserAgentCommand)
        .where(
          and(
            eq(browserAgentCommand.id, row.id),
            eq(browserAgentCommand.runId, runId),
          ),
        )
        .limit(1);
    if (latest) row = latest;
  }
  // Also when a claim or an earlier delivery of this wake ended it.
  if ((await pageBefore(db, row.id)) === "unread")
    await dropFollowers(db, row.id);
  const observation =
    row.status === "completed"
      ? await deliverableObservation(db, row, undefined, forMember)
      : null;
  if (row.status === "completed" && !observation) {
    return {
      commandId: row.id,
      status: "cancelled" as const,
      url: null,
      observation: null,
      errorCode: "scope_changed",
      errorMessage: "This page is no longer in the active browser scope.",
    };
  }
  return {
    commandId: row.id,
    status: row.status,
    url: row.url,
    observation,
    errorCode: row.errorCode,
    errorMessage: row.errorMessage,
  };
}

// ---- Chrome claim & result reporting -------------------------------------

const commandLog = createLogger("capture-command");

function normalizeLabelPart(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

/**
 * Combines a store name with a product or order subject for Chrome claim copy,
 * avoiding a repeated store prefix when the subject already starts with it.
 */
export function formatClaimLabel(
  storeName: string | null | undefined,
  subject: string | null | undefined,
  fallback: string,
): string {
  const store = normalizeLabelPart(storeName);
  const item = normalizeLabelPart(subject);
  if (store && item) {
    const storeLower = store.toLowerCase();
    const itemLower = item.toLowerCase();
    if (
      itemLower === storeLower ||
      (itemLower.startsWith(storeLower) &&
        /^[\s·\-—:,(]/u.test(item.slice(store.length)))
    ) {
      return item;
    }
    return `${store} · ${item}`;
  }
  return item ?? store ?? fallback;
}

/** What a Run works on, named as Capture names it. */
async function claimTarget(tx: Database, input: PurchaseRepairRunInput) {
  // It opens no page, so no browser ever gets a command of it.
  if (input.targetKind === "saved_page" || input.targetKind === "investigation")
    return { target: undefined, storeName: undefined };
  if (input.targetKind === "vendor_account") {
    const storeName = normalizeLabelPart(input.vendorName) ?? undefined;
    return {
      storeName,
      target: {
        kind: input.targetKind,
        shortcode: input.vendorAccountShortcode,
        label: input.search
          ? formatClaimLabel(
              storeName,
              "Order history",
              input.vendorAccountShortcode,
            )
          : (storeName ?? input.vendorAccountShortcode),
      },
    };
  }
  if (input.targetKind === "product") {
    let storeName: string | undefined;
    if (input.vendorId) {
      const [store] = await repositoryQueries(tx)
        .select({ name: vendor.name })
        .from(vendor)
        .where(
          and(
            eq(vendor.id, parseEntityId("vendor", input.vendorId)),
            notDeleted(vendor),
          ),
        );
      storeName = normalizeLabelPart(store?.name) ?? undefined;
    }
    return {
      storeName,
      target: {
        kind: input.targetKind,
        shortcode: input.productShortcode,
        label: formatClaimLabel(
          storeName,
          input.productName,
          input.productShortcode,
        ),
      },
    };
  }
  const shortcode = input.purchaseShortcode;
  const [row] = await repositoryQueries(tx)
    .select({
      label: purchase.displayLabel,
      orderId: purchase.orderId,
      vendorName: vendor.name,
    })
    .from(purchase)
    .leftJoin(vendor, and(eq(vendor.id, purchase.vendorId), notDeleted(vendor)))
    .where(eq(purchase.shortcode, shortcode));
  const storeName = normalizeLabelPart(row?.vendorName) ?? undefined;
  const displayLabel = normalizeLabelPart(row?.label);
  const orderId = normalizeLabelPart(row?.orderId);
  const subject =
    displayLabel &&
    (!storeName || displayLabel.toLowerCase() !== storeName.toLowerCase())
      ? displayLabel
      : orderId
        ? `Order ${orderId}`
        : (displayLabel ?? shortcode);
  return {
    storeName,
    target: {
      kind: "purchase" as const,
      shortcode,
      label: formatClaimLabel(storeName, subject, shortcode),
    },
  };
}

export async function claimNextBrowserCommand(
  db: Database,
  grant: ActiveGrant,
  now = new Date(),
  /** Whether this browser's build can leave a page's pictures alone. */
  skipImages = false,
  productResearch = false,
): Promise<BrowserAgentCommandClaimOut> {
  const startedAt = Date.now();
  let pickupMs = 0;
  const captureReady =
    productResearch &&
    skipImages &&
    (await hasPendingProductCapture(db, grant, now));
  const claim = async (tx: Database): Promise<BrowserAgentCommandClaimOut> => {
    await lockMemberCommands(tx, grant.member.ledgerPartyId);
    const q = repositoryQueries(tx);

    // Expire overdue pending/claimed commands.
    await q
      .update(browserAgentCommand)
      .set(expiredCommand(now))
      .where(
        and(
          eq(browserAgentCommand.ledgerPartyId, grant.member.ledgerPartyId),
          inArray(browserAgentCommand.status, ["pending", "claimed"]),
          or(
            lt(browserAgentCommand.expiresAt, now),
            and(
              sql`starts_with(${browserAgentCommand.piTaskId}, ${PRODUCT_CAPTURE_COMMAND})`,
              lt(browserAgentCommand.claimExpiresAt, now),
            ),
          ),
        ),
      );

    // Release lapsed leases while command TTL is still alive.
    await q
      .update(browserAgentCommand)
      .set({
        status: "pending",
        claimedByGrantId: null,
        claimToken: null,
        claimExpiresAt: null,
        updatedAt: now,
      })
      .where(
        and(
          eq(browserAgentCommand.ledgerPartyId, grant.member.ledgerPartyId),
          eq(browserAgentCommand.status, "claimed"),
          sql`NOT starts_with(${browserAgentCommand.piTaskId}, ${PRODUCT_CAPTURE_COMMAND})`,
          lt(browserAgentCommand.claimExpiresAt, now),
          gt(browserAgentCommand.expiresAt, now),
        ),
      );

    const batchSize = 10;
    type Cursor = { cursorTime: string; command: { id: string } };
    const batch = (after?: Cursor) =>
      q
        .select({
          command: browserAgentCommand,
          // A JS Date loses microseconds and can shift a timestamp without time zone.
          cursorTime: sql<string>`${browserAgentCommand.createdAt}::text`,
          runShortcode: runTable.shortcode,
          runStatus: runTable.status,
          runGeneration: runTable.dispatchEventId,
          runInput: runTable.input,
          runTrigger: runTable.trigger,
          currentTarget: currentRepairTarget(),
        })
        .from(browserAgentCommand)
        .innerJoin(runTable, eq(runTable.id, browserAgentCommand.runId))
        .where(
          and(
            eq(browserAgentCommand.ledgerPartyId, grant.member.ledgerPartyId),
            eq(browserAgentCommand.userId, grant.member.userId),
            eq(browserAgentCommand.status, "pending"),
            captureReady
              ? undefined
              : sql`NOT starts_with(${browserAgentCommand.piTaskId}, ${PRODUCT_CAPTURE_COMMAND})`,
            gt(browserAgentCommand.expiresAt, now),
            or(
              isNull(browserAgentCommand.targetGrantId),
              eq(browserAgentCommand.targetGrantId, grant.grantId),
            ),
            or(
              eq(runTable.purpose, runPurpose.enum.purchase_repair),
              captureReady
                ? and(
                    eq(runTable.purpose, runPurpose.enum.product_enrichment),
                    sql`starts_with(${browserAgentCommand.piTaskId}, ${PRODUCT_CAPTURE_COMMAND})`,
                  )
                : undefined,
            ),
            eq(runTable.actorUserId, grant.member.userId),
            eq(runTable.ledgerPartyId, grant.member.ledgerPartyId),
            isNull(runTable.deletedAt),
            isNull(runTable.retiredAt),
            after
              ? sql`(${browserAgentCommand.createdAt}, ${browserAgentCommand.id}) >
                (${after.cursorTime}::timestamp, ${after.command.id}::uuid)`
              : undefined,
          ),
        )
        .orderBy(
          asc(browserAgentCommand.createdAt),
          asc(browserAgentCommand.id),
        )
        .limit(batchSize);

    type Candidate = Awaited<ReturnType<typeof batch>>[number];
    const valid: Array<
      Candidate & { repairInput: PurchaseRepairRunInput | null }
    > = [];
    const staleIds: string[] = [];
    let waiting = 0;
    let after: Cursor | undefined;
    do {
      const candidates = await batch(after);
      for (const item of candidates) {
        const before = await pageBefore(tx, item.command.afterCommandId);
        if (before === "open") waiting += 1;
        // Pi removes one that will never open once it reads how the other ended.
        if (before !== "read") continue;
        const run = { id: item.command.runId, trigger: item.runTrigger };
        if (inQuietHours(run, now) || (isUnattended(run) && !skipImages))
          continue;
        if (item.command.piTaskId.startsWith(PRODUCT_CAPTURE_COMMAND)) {
          if (
            item.runStatus === "running" &&
            item.runGeneration === item.command.generation &&
            (await productCaptureClaimAllowed(
              tx,
              grant,
              item.runInput,
              item.command,
              now,
            ))
          )
            valid.push({ ...item, repairInput: null });
          else staleIds.push(item.command.id);
          continue;
        }
        const parsedRunInput = purchaseRepairRunInput.safeParse(item.runInput);
        const parsedUrl = parseVerifiedBrowserUrl(item.command.url);
        const ok =
          item.currentTarget &&
          item.runStatus === "running" &&
          item.runGeneration === item.command.generation &&
          parsedRunInput.success &&
          parsedUrl !== null &&
          isOriginAllowedForRun(
            parsedUrl.hostname,
            parsedRunInput.data.allowedOrigins,
          );
        const target = ok
          ? { input: parsedRunInput.data, member: grant.member, run }
          : null;
        if (
          target &&
          (await mayContinue(tx, target)) &&
          (await commandStillAllowed(tx, target, item.command))
        )
          valid.push({ ...item, repairInput: target.input });
        else staleIds.push(item.command.id);
      }
      after = candidates.length === batchSize ? candidates.at(-1) : undefined;
    } while (!valid.length && after);
    if (staleIds.length > 0) {
      await q
        .update(browserAgentCommand)
        .set({
          status: "cancelled",
          claimToken: null,
          updatedAt: now,
          completedAt: now,
        })
        .where(inArray(browserAgentCommand.id, staleIds));
    }

    const chosen = valid[0];
    if (!chosen) {
      return { command: null, pendingCount: 0 };
    }

    const claimToken = crypto.randomUUID();
    const claimExpiresAt = new Date(
      Math.min(
        now.getTime() + BROWSER_COMMAND_LEASE_MS,
        chosen.command.expiresAt.getTime(),
      ),
    );
    const claimed = await q
      .update(browserAgentCommand)
      .set({
        status: "claimed",
        targetGrantId: grant.grantId,
        claimedByGrantId: grant.grantId,
        claimToken,
        claimExpiresAt,
        updatedAt: now,
      })
      .where(
        and(
          eq(browserAgentCommand.id, chosen.command.id),
          eq(browserAgentCommand.status, "pending"),
          gt(browserAgentCommand.expiresAt, now),
        ),
      )
      .returning({ id: browserAgentCommand.id });
    if (claimed.length !== 1) {
      return { command: null, pendingCount: 0 };
    }

    // Keep this dispatch on the first browser, including work already queued
    // and retries after a lease expires. Enqueue shares the member lock.
    if (!chosen.command.targetGrantId) {
      await q
        .update(browserAgentCommand)
        .set({ targetGrantId: grant.grantId })
        .where(
          and(
            eq(browserAgentCommand.runId, chosen.command.runId),
            eq(browserAgentCommand.generation, chosen.command.generation),
            eq(browserAgentCommand.status, "pending"),
            isNull(browserAgentCommand.targetGrantId),
          ),
        );
    }
    pickupMs = Math.max(0, now.getTime() - chosen.command.createdAt.getTime());
    const runInput = chosen.repairInput;
    if (runInput === null) {
      const captureScope = productCaptureInput.parse(chosen.runInput);
      const [target] = await q
        .select({ shortcode: product.shortcode, name: product.name })
        .from(product)
        .where(
          and(
            eq(product.id, parseEntityId("product", captureScope.productId)),
            notDeleted(product),
          ),
        );
      const [store] = await q
        .select({ name: vendor.name })
        .from(vendor)
        .where(
          and(
            eq(vendor.id, parseEntityId("vendor", captureScope.vendorId)),
            notDeleted(vendor),
          ),
        );
      const storeName = normalizeLabelPart(store?.name) ?? undefined;
      return {
        command: {
          id: chosen.command.id,
          claimToken,
          runShortcode: parseShortcodeFor("run", chosen.runShortcode),
          kind: chosen.command.kind,
          url: chosen.command.url,
          expectedHost: chosen.command.expectedHost,
          ...(storeName && { storeName }),
          sectionHint: null,
          claimExpiresAt: claimExpiresAt.toISOString(),
          skipImages: true as const,
          productResearch: true as const,
          ...(captureScope.visit.kind === "order" &&
            !captureScope.orderFoundInHistory &&
            captureScope.historyUrl &&
            new URL(captureScope.historyUrl).origin ===
              new URL(chosen.command.url).origin && {
              productResearchHistory: captureScope.historyUrl,
            }),
          target: target
            ? {
                kind: "product" as const,
                shortcode: target.shortcode,
                label: formatClaimLabel(
                  storeName,
                  target.name,
                  target.shortcode,
                ),
              }
            : undefined,
        },
        pendingCount: valid.length - 1 + waiting,
      };
    }
    const run = { trigger: chosen.runTrigger };
    const storeDomain = runInput.allowedOrigins
      .filter((domain) =>
        browserHostMatchesDomain(chosen.command.expectedHost, domain),
      )
      .toSorted((a, b) => a.length - b.length)[0];
    const claimedTarget = await claimTarget(tx, runInput);
    return {
      command: {
        id: chosen.command.id,
        claimToken,
        runShortcode: parseShortcodeFor("run", chosen.runShortcode),
        kind: chosen.command.kind,
        url: chosen.command.url,
        expectedHost: chosen.command.expectedHost,
        storeDomain: isUnattended(run) ? undefined : storeDomain,
        ...(claimedTarget.storeName && { storeName: claimedTarget.storeName }),
        listingDomain:
          storeDomain && holdsManyStores(storeDomain) ? undefined : storeDomain,
        sectionHint: null,
        claimExpiresAt: claimExpiresAt.toISOString(),
        ...(isUnattended(run) &&
          !isUnattendedListing(run, runInput, chosen.command.url) && {
            skipImages: true as const,
          }),
        target: claimedTarget.target,
      },
      pendingCount: valid.length - 1 + waiting,
    };
  };
  // Capture validates its Product under the same lock order as admission and
  // reporting. Ordinary polls and polls racing a newly queued page stay cheap.
  const claimForGrant = (db: Database) => withGrantFence(db, grant, claim);
  const result = await (captureReady
    ? withMoneyLock(db, claimForGrant)
    : claimForGrant(db));
  if (result.command) {
    commandLog.info("Capture command claimed", {
      commandId: result.command.id,
      pickupMs,
      claimMs: Date.now() - startedAt,
    });
  }
  return result;
}

export async function reportBrowserCommandResult(
  db: Database,
  grant: ActiveGrant,
  commandId: string,
  rawInput: BrowserAgentCommandResultInput,
  now = new Date(),
): Promise<BrowserAgentCommandResultOut> {
  const input = browserAgentCommandResultInput.parse(rawInput);
  if (await isProductCaptureCommand(db, grant, commandId))
    return reportProductCaptureCommand(db, grant, commandId, input, now);

  const settled = await withGrantFence(db, grant, async (tx) => {
    await lockMemberCommands(tx, grant.member.ledgerPartyId);
    const q = repositoryQueries(tx);
    const [row] = await q
      .select()
      .from(browserAgentCommand)
      .where(
        and(
          eq(browserAgentCommand.id, commandId),
          eq(browserAgentCommand.ledgerPartyId, grant.member.ledgerPartyId),
          eq(browserAgentCommand.userId, grant.member.userId),
        ),
      )
      .limit(1);
    if (!row) {
      return {
        accepted: false,
        status: "expired" as const,
        signal: null,
      };
    }
    if (
      row.status !== "claimed" ||
      row.claimedByGrantId !== grant.grantId ||
      row.claimToken === null ||
      row.claimToken !== input.claimToken ||
      (row.claimExpiresAt && row.claimExpiresAt < now)
    ) {
      return {
        accepted: false,
        status: row.status,
        signal: null,
      };
    }

    const claimFence = and(
      eq(browserAgentCommand.id, row.id),
      eq(browserAgentCommand.status, "claimed"),
      eq(browserAgentCommand.claimedByGrantId, grant.grantId),
      eq(browserAgentCommand.claimToken, input.claimToken),
    );

    const loaded = await loadActivePurchaseRepairRun(tx, row.runId);
    if (
      !loaded ||
      loaded.run.status !== "running" ||
      loaded.run.dispatchEventId !== row.generation ||
      !(await commandStillAllowed(tx, loaded, row))
    ) {
      await q
        .update(browserAgentCommand)
        .set({
          status: "cancelled",
          claimedByGrantId: null,
          claimToken: null,
          claimExpiresAt: null,
          // After a Run Cubby started by itself stops, a sign-in or a check
          // the store asked it for still holds for the account.
          errorCode: sql`(SELECT ${
            (input.outcome === "failed"
              ? input.errorCode
              : input.observation.challenge.reason) ?? null
          }::text FROM ${runTable} WHERE ${runTable.id} = ${row.runId}
            AND ${runTable.trigger} = ${runTrigger.enum.scheduled})`,
          updatedAt: now,
          completedAt: now,
        })
        .where(claimFence);
      return { accepted: false, status: "cancelled" as const, signal: null };
    }

    const recordFailure = async (failure: {
      errorCode?: string | null;
      errorMessage?: string | null;
      observedUrl?: string;
      redirectOrigin?: string;
    }) => {
      const updated = await q
        .update(browserAgentCommand)
        .set({
          status: "failed",
          claimedByGrantId: null,
          claimToken: null,
          claimExpiresAt: null,
          errorCode: failure.errorCode,
          errorMessage: failure.errorMessage,
          updatedAt: now,
          completedAt: now,
        })
        .where(claimFence)
        .returning({ status: browserAgentCommand.status });
      if (updated.length !== 1) {
        return { accepted: false, status: "expired" as const, signal: null };
      }
      const changedRedirectOrigin =
        failure.errorCode === "host_changed" &&
        failure.redirectOrigin &&
        URL.parse(row.url)?.origin !== failure.redirectOrigin
          ? productResearchRedirectOrigin.safeParse(failure.redirectOrigin).data
          : undefined;
      if (
        changedRedirectOrigin &&
        isUnattended(loaded.run) &&
        !isUnattendedListing(loaded.run, loaded.input, row.url)
      ) {
        const observedRedirect = {
          origin: changedRedirectOrigin,
          at: now.toISOString(),
          commandId: row.id,
        };
        await q
          .update(runTable)
          .set({
            input: sql`coalesce(${runTable.input}, '{}'::jsonb) || ${JSON.stringify({ observedRedirect })}::jsonb`,
            updatedAt: now,
          })
          .where(eq(runTable.id, row.runId));
      }
      return {
        accepted: true,
        status: "failed" as const,
        signal: {
          runId: row.runId,
          taskId: row.piTaskId,
          key: row.id,
          value: {
            commandId: row.id,
            status: "failed",
            errorCode: failure.errorCode,
            ...(failure.observedUrl
              ? { observedUrl: failure.observedUrl }
              : {}),
          },
        },
      };
    };

    if (input.outcome === "completed") {
      const finalParsed = parseVerifiedBrowserUrl(input.observation.finalUrl);
      const landed =
        finalParsed &&
        (finalParsed.href === row.url ||
          (await orderBinding(tx, loaded, finalParsed.href)) !== false) &&
        isOriginAllowedForRun(
          finalParsed.hostname,
          loaded.input.allowedOrigins,
        );
      const walk = searchInput(loaded.input);
      const runInput = loaded.input;
      const admission =
        isUnattended(loaded.run) &&
        "admission" in runInput &&
        runInput.admission;
      const kept =
        (walk &&
          (await searchedPage(
            tx,
            loaded.member,
            walk,
            row.url,
            input.observation,
          ))) ||
        (admission &&
          (isUnattendedListing(loaded.run, loaded.input, row.url)
            ? unattendedListing(input.observation, row.url)
            : unattendedPage(
                input.observation,
                row.url,
                admission.orderNumber,
                await purchaseItems(
                  tx,
                  parseEntityId("purchase", runInput.purchaseId),
                ),
              )));
      const refusal =
        (kept && !kept.page && kept) ||
        (landed
          ? null
          : {
              errorCode: "host_changed",
              errorMessage:
                "Landed page host is not approved or is denied for this member.",
            });
      if (!landed || refusal) {
        return recordFailure({
          errorCode: refusal?.errorCode,
          errorMessage: refusal?.errorMessage,
          ...(!landed &&
            !(kept && !kept.page) &&
            finalParsed && { redirectOrigin: finalParsed.origin }),
        });
      }

      const sanitizedObservation = {
        ...scopeObservationLinks(
          (kept && kept.page) || input.observation,
          loaded.input.allowedOrigins,
        ),
        ...(input.captureMs && { captureMs: input.captureMs }),
        // The last claim stamps updatedAt. Use server clocks so a device
        // clock offset cannot shift time between pickup and execution.
        pickupMs:
          row.updatedAt >= row.createdAt && row.updatedAt <= now
            ? row.updatedAt.getTime() - row.createdAt.getTime()
            : undefined,
        finalUrl: finalParsed.toString(),
        origin: finalParsed.origin,
      };

      const updated = await q
        .update(browserAgentCommand)
        .set({
          status: "completed",
          claimedByGrantId: null,
          claimToken: null,
          claimExpiresAt: null,
          observation: sanitizedObservation,
          errorCode: null,
          errorMessage: null,
          updatedAt: now,
          completedAt: now,
        })
        .where(claimFence)
        .returning({ status: browserAgentCommand.status });
      if (updated.length !== 1) {
        return { accepted: false, status: "expired" as const, signal: null };
      }
      return {
        accepted: true,
        status: "completed" as const,
        signal: {
          runId: row.runId,
          taskId: row.piTaskId,
          key: row.id,
          value: { commandId: row.id, status: "completed" },
        },
      };
    }

    return recordFailure({
      errorCode: input.errorCode,
      errorMessage: input.errorMessage,
      observedUrl: input.observedUrl,
      redirectOrigin: input.redirectOrigin,
    });
  });

  if (
    input.outcome === "completed" &&
    input.observation.images.some((image) => image.stagedMediaKey)
  ) {
    const [owner] = await repositoryQueries(db)
      .select({
        trigger: runTable.trigger,
        kept: browserAgentCommand.observation,
      })
      .from(browserAgentCommand)
      .innerJoin(runTable, eq(runTable.id, browserAgentCommand.runId))
      .where(eq(browserAgentCommand.id, commandId));
    // A Run nobody asked for keeps no picture but those of a listing it kept.
    if (owner && isUnattended(owner)) {
      const keptKeys = new Set(
        (owner.kept?.images ?? []).flatMap(
          (image) => image.stagedMediaKey ?? [],
        ),
      );
      const unkeptImages = input.observation.images.filter(
        (image) => image.stagedMediaKey && !keptKeys.has(image.stagedMediaKey),
      );
      if (unkeptImages.length)
        await releasePictures(db, grant, {
          ...input.observation,
          images: unkeptImages,
        });
    }
  }

  const signal = settled.signal;
  if (signal) {
    const recipients = await browserWaiters(db, signal.runId);
    const deliveries = await Promise.all(
      recipients(signal.key, signal.taskId).map((taskId) =>
        deliverPurchaseRepairSignal({
          runId: signal.runId,
          signalKind: "browser_command",
          taskId,
          key: signal.key,
          value: signal.value,
        }),
      ),
    );
    if (
      deliveries.some((delivered) => !delivered.ok && delivered.status >= 500)
    ) {
      // Transient DO signal failure after retries: wake the coordinator Run Pass
      // durably via Postgres/Queue so Pi never sleeps until timeout.
      const loadedRun = await loadActivePurchaseRepairRun(
        db,
        settled.signal.runId,
      );
      if (loadedRun?.run.dispatchEventId) {
        await scheduleCoordinatorExecution(db, {
          runId: settled.signal.runId,
          purpose: runPurpose.enum.purchase_repair,
          trigger: loadedRun.run.trigger,
        });
      }
    }
  }

  return { accepted: settled.accepted, status: settled.status };
}
