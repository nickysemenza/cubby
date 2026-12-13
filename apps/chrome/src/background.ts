import {
  needsLinks,
  planEvidence,
  summarizeChecks,
  type OrderGap,
} from "./enrichment.ts";
import { validateReceipt, parsePrintedUsd } from "./receipt-engine.ts";
import {
  collectPageEvidence,
  normalizeFacts,
  evidencePage,
  knownOrders,
} from "./page-evidence.ts";
import { freshReceipt } from "./fresh.ts";
import { wholeFoodsReceipt } from "./grocery.ts";
import { extractAmazonOrder, type ExtractionResult } from "./extract-amazon.ts";
import {
  sameDestination,
  forgetHistoryDetail,
  ignoreHistoryDetail,
  withHistoryDetail,
} from "./history-tabs.ts";
import { isOrderHistory, orderHistory } from "./order-history.ts";
import {
  orderNumber,
  retailerByKey,
  retailerForOrderPage,
  type Retailer,
  type RetailerKey,
} from "./retailers.ts";
import {
  appendCapture,
  rememberSummaries,
  readState,
  updateCaptureAttempts,
  updateApprovals,
  writeConnection,
  type CaptureRecord,
  type Connection,
  type ExtensionState,
} from "./state.ts";

const EXTRACTOR_VERSION = `amazon-${chrome.runtime.getManifest().version}`;
const REQUEST_TIMEOUT = 25_000;
const MAX_HISTORY_DETAILS = 10;
const amazon = retailerByKey("amazon");

const TERMINAL_REFUSALS = new Set([
  "unauthorized",
  "grant_revoked",
  "binding_invalid",
]);

function permission(retailer: Retailer) {
  return chrome.permissions.contains({ origins: [...retailer.originPatterns] });
}

async function retailerEnabled(retailer: Retailer, url: string) {
  const { approvals } = await readState();
  return Boolean(
    approvals[retailer.key] &&
    (!new URL(url).pathname.startsWith("/fopo/") ||
      approvals.amazon?.wholeFoods) &&
    (await permission(retailer)),
  );
}

async function connected(connection: Connection) {
  const { connection: latest } = await readState();
  return (
    latest?.token === connection.token &&
    latest.origin === connection.origin &&
    !latest.refusedAt
  );
}

async function managedUrl(tabId: number, expected: string) {
  const tab = await chrome.tabs.get(tabId);
  if (
    !tab.url ||
    tab.active ||
    tab.pendingUrl ||
    !sameDestination(expected, tab.url)
  )
    throw new Error("Managed tab changed");
  return tab.url;
}

async function stillOn(tabId: number, url: string, managed = false) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  return (
    !!tab?.url &&
    (managed ? sameDestination(url, tab.url) : tab.url === url) &&
    (tab.status === "complete" ||
      isOrderHistory(url) ||
      (managed && !tab.active)) &&
    !tab.pendingUrl
  );
}

async function request(
  connection: Connection,
  path: string,
  signal?: AbortSignal,
  payload?: unknown,
) {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT);
  const response = await fetch(connection.origin + "/api/capture/" + path, {
    method: payload === undefined ? "GET" : "POST",
    headers: {
      authorization: "CubbyCapture " + connection.token,
      ...(payload === undefined ? {} : { "content-type": "application/json" }),
    },
    body: payload === undefined ? undefined : JSON.stringify(payload),
    credentials: "omit",
    cache: "no-store",
    redirect: "error",
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  const body = (await response.json()) as {
    saved?: number;
    replayed?: number;
    status?: string;
    error?: string;
    message?: string;
    match?: string;
    extractionStatus?: "ok" | "needs_review";
    extractionReason?: string | null;
    gaps?: OrderGap[];
    missing?: unknown;
    held?: unknown;
  };
  return { response, body };
}

async function stopRevoked(connection: Connection, message: string) {
  if (await connected(connection))
    await writeConnection({
      ...connection,
      refusedAt: new Date().toISOString(),
      refusal: message,
    });
}

async function activeGrant(connection: Connection, signal?: AbortSignal) {
  const { response, body } = await request(connection, "grant", signal);
  const revoked =
    body.status === "revoked" || TERMINAL_REFUSALS.has(body.error ?? "");
  if (revoked) await stopRevoked(connection, "This capture key was revoked.");
  return { active: response.ok && body.status === "active", revoked };
}

async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value),
  );
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

const sent = (record: CaptureRecord) =>
  record.outcome === "ingested" ||
  record.outcome === "replayed" ||
  record.outcome === "skipped_unchanged";

async function recordOutcome(
  connection: Connection,
  tabId: number,
  orderId: string,
  outcome: CaptureRecord["outcome"],
  detail: string,
  fingerprint = "",
  preview?: Pick<CaptureRecord, "kind" | "total" | "previews">,
) {
  await appendCapture(connection, {
    retailer: "amazon",
    orderId,
    at: new Date().toISOString(),
    fingerprint,
    ...preview,
    outcome,
    detail,
  });
  const [text, color] =
    outcome === "failed"
      ? ["!", "#b45309"]
      : outcome === "refused"
        ? ["×", "#b91c1c"]
        : ["✓", "#15803d"];
  await chrome.action.setBadgeText({ tabId, text }).catch(() => {});
  await chrome.action.setBadgeBackgroundColor({ tabId, color }).catch(() => {});
}

/** Both visited details and history details use the same extraction and intake. */
async function captureTab(
  tabId: number,
  url: string,
  mode: "automatic" | "retry" | "history",
  signal?: AbortSignal,
) {
  const retailer = retailerForOrderPage(url);
  const id = orderNumber(url);
  const { connection } = await readState();
  if (!retailer || !id || !connection || connection.refusedAt) return false;
  const approved = async () =>
    !signal?.aborted &&
    (await connected(connection)) &&
    (await retailerEnabled(retailer, url)) &&
    (await stillOn(tabId, url, mode === "history")) &&
    !signal?.aborted;
  if (!(await approved())) return false;

  try {
    if (
      mode === "automatic" &&
      !(await updateCaptureAttempts(connection, id, true))
    )
      return false;
    // The grant request contains neither order nor tab data.
    const grant = await activeGrant(connection, signal);
    if (grant.revoked) {
      const state = await readState();
      if (
        state.connection?.token === connection.token &&
        (await stillOn(tabId, url, mode === "history"))
      )
        await recordOutcome(
          connection,
          tabId,
          id,
          "refused",
          "Reconnect in Cubby.",
        );
    }
    if (!grant.active || !(await approved())) return false;
    const [injected] = await chrome.scripting.executeScript({
      target: { tabId },
      func: new URL(url).pathname.startsWith("/fopo/")
        ? wholeFoodsReceipt
        : new URL(url).pathname.startsWith("/uff/")
          ? freshReceipt
          : extractAmazonOrder,
      args: [
        EXTRACTOR_VERSION,
        mode === "history" ? await managedUrl(tabId, url) : url,
      ],
    });
    if (!(await approved())) return false;
    const extraction = injected?.result
      ? await validateReceipt(injected.result as ExtractionResult)
      : undefined;
    if (!extraction?.ok) {
      const reason = extraction?.reason ?? "no_result";
      await recordOutcome(connection, tabId, id, "failed", reason);
      return [
        "unsupported_payment",
        "unsupported_currency",
        "incomplete_receipt",
        "invalid_receipt",
        "no_items_found",
      ].includes(reason);
    }

    const { order } = extraction;
    if (id !== order.orderId) return false;
    const preview = {
      kind: url.includes("/uff/")
        ? "Fresh"
        : url.includes("/fopo/")
          ? "Whole Foods"
          : "Amazon",
      products: order.lines.flatMap((line) =>
        line.productUrl ? [line.productUrl.split("/").at(-1)!] : [],
      ),
      productCount: order.lines.length,
      total: order.grandTotal,
      previews: order.lines.slice(0, 4).map(({ title, imageUrl }) => ({
        title,
        ...(imageUrl ? { imageUrl } : {}),
      })),
    };
    // Preserve the original fingerprint format across extension upgrades.
    const fingerprint = await sha256(
      JSON.stringify({ ...order, extractorVersion: "amazon-0.1.0" }),
    );
    const { captures } = await readState();
    if (!(await approved())) return false;
    // History requests need a server acknowledgment even for unchanged facts.
    if (
      mode !== "history" &&
      captures.some(
        (record) =>
          record.orderId === id &&
          record.fingerprint === fingerprint &&
          sent(record),
      )
    ) {
      await recordOutcome(
        connection,
        tabId,
        id,
        "skipped_unchanged",
        "Already sent; unchanged since.",
        fingerprint,
        preview,
      );
      await updateCaptureAttempts(connection, id, false);
      return true;
    }

    const { response, body } = await request(connection, "retailer", signal, {
      version: 1,
      client: "chrome_extension",
      order,
    });
    if (!(await approved())) return false;
    if (
      response.ok &&
      (body.status === "ingested" || body.status === "replayed")
    ) {
      await recordOutcome(
        connection,
        tabId,
        id,
        body.status,
        body.extractionStatus === "needs_review"
          ? `Needs review: ${body.extractionReason ?? "totals do not reconcile"}`
          : (body.match ?? ""),
        fingerprint,
        preview,
      );
      await updateCaptureAttempts(connection, id, false);
      return true;
    }
    if (TERMINAL_REFUSALS.has(body.error ?? ""))
      await stopRevoked(connection, body.message ?? body.error!);
    await recordOutcome(
      connection,
      tabId,
      id,
      "refused",
      body.message ?? `HTTP ${response.status}`,
      fingerprint,
    );
    return [
      "account_conflict",
      "invalid_payload",
      "payload_too_large",
    ].includes(body.error ?? "");
  } catch {
    if (await approved())
      await recordOutcome(connection, tabId, id, "failed", "capture_failed");
    return false;
  }
}

const pending = new Map<string, Promise<boolean>>();
function captureOnce(
  tabId: number,
  url: string,
  mode: "automatic" | "retry" | "history" = "automatic",
  signal?: AbortSignal,
): Promise<boolean> {
  const id = orderNumber(url);
  if (!id) return Promise.resolve(false);
  const existing = pending.get(id);
  if (existing)
    return mode === "history"
      ? existing.then(() => captureOnce(tabId, url, mode, signal))
      : existing;
  const task = captureTab(tabId, url, mode, signal).finally(() =>
    pending.delete(id),
  );
  pending.set(id, task);
  return task;
}

const histories = new Map<number, AbortController>();
// Serialize the detail batches across all visited history tabs.
let backfill = Promise.resolve();

function historyProgress(tabId: number, signal: AbortSignal) {
  const states: Record<string, string> = {};
  return async (
    message: string,
    patch: Record<string, string> = {},
    badge = "…",
  ) => {
    if (signal.aborted) return;
    Object.assign(states, patch);
    await chrome.storage.session.set({
      ["history:" + tabId]: { message, states, updatedAt: Date.now() },
    });
    await chrome.action.setBadgeText({ tabId, text: badge }).catch(() => {});
  };
}
async function captureHistory(
  tabId: number,
  tab: chrome.tabs.Tab,
  url: string,
  signal: AbortSignal,
) {
  const { connection, approvals } = await readState();
  if (!connection || connection.refusedAt) return;
  const progress = historyProgress(tabId, signal);
  const approved = async () =>
    !signal.aborted &&
    (await connected(connection)) &&
    (await retailerEnabled(amazon, url)) &&
    (await stillOn(tabId, url)) &&
    !signal.aborted;
  const paused = () =>
    progress(
      "List check paused. Check site access and revisit this page.",
      {},
      "!",
    );
  if (!(await approved())) return paused();
  await progress("Checking this page…");
  if (!(await activeGrant(connection, signal)).active)
    return progress("Check your Cubby connection.", {}, "!");
  const scan = async () => {
    if (!(await approved())) return [];
    const [page] = await chrome.scripting.executeScript({
      target: { tabId },
      func: orderHistory,
      args: [url, Boolean(approvals.amazon?.wholeFoods)],
    });
    return page?.result ?? [];
  };
  let orders = await scan();
  for (const delay of [500, 1500, 3000]) {
    if (orders.length || signal.aborted) break;
    await new Promise((resolve) => setTimeout(resolve, delay));
    orders = await scan();
  }
  if (!orders.length)
    return progress("No supported orders found on this page.", {}, "!");
  if (
    !(await approved()) ||
    (orders.some((o) => o.kind === "Whole Foods") &&
      !(await retailerEnabled(
        amazon,
        "https://www.amazon.com/fopo/order-details",
      )))
  )
    return paused();
  await progress("Checking " + orders.length + " orders with Cubby…");
  const check = () =>
    request(connection, "history", signal, {
      version: 1,
      orders: orders.map(
        ({
          url: _url,
          links: _links,
          hasPackage: _package,
          previews: _previews,
          ...summary
        }) => summary,
      ),
    });
  const { response, body } = await check();
  if (TERMINAL_REFUSALS.has(body.error ?? "")) {
    await progress("Reconnect to Cubby.", {}, "!");
    await stopRevoked(connection, body.message ?? body.error!);
    return;
  }
  if (
    !response.ok ||
    !Array.isArray(body.missing) ||
    !Array.isArray(body.held) ||
    !body.missing.every((id) => typeof id === "string") ||
    !body.held.every((id) => typeof id === "string")
  )
    return progress(
      "Cubby could not check this list (HTTP " + response.status + ").",
      {},
      "!",
    );
  const missing = new Set(body.missing);
  const held = new Set(body.held);
  if (await approved()) await rememberSummaries(connection, orders, held);
  const candidates = orders.filter(
    (order) =>
      (missing.has(order.orderId) ||
        needsLinks(
          order,
          body.gaps?.find((g) => g.orderId === order.orderId),
          approvals.amazon?.evidence,
        )) &&
      !held.has(order.orderId) &&
      orderNumber(order.url) === order.orderId &&
      new URL(order.url).origin === new URL(url).origin,
  );
  candidates.sort(
    (a, b) => Number(missing.has(b.orderId)) - Number(missing.has(a.orderId)),
  );
  const states: Record<string, string> = Object.fromEntries(
    orders.map((o) => [
      o.orderId,
      held.has(o.orderId)
        ? "Review"
        : missing.has(o.orderId)
          ? "Queued"
          : "Already saved",
    ]),
  );
  const enrich = async (readAgain: boolean) => {
    if (
      !Array.isArray(body.gaps) ||
      !Object.values(approvals.amazon?.evidence ?? {}).some(Boolean)
    )
      return;
    const plan = async (refresh: boolean) => {
      if (
        !(await approved()) ||
        (orders.some((o) => o.kind === "Whole Foods") &&
          !(await readState()).approvals.amazon?.wholeFoods)
      )
        return;
      const result = refresh ? await check() : { response, body };
      if (TERMINAL_REFUSALS.has(result.body.error ?? "")) {
        await progress("Reconnect to Cubby.", {}, "!");
        await stopRevoked(
          connection,
          result.body.message ?? result.body.error!,
        );
        return;
      }
      if (
        !result.response.ok ||
        !Array.isArray(result.body.gaps) ||
        !Array.isArray(result.body.held) ||
        !Array.isArray(result.body.missing)
      )
        throw new Error("Could not recheck orders");
      const blocked = new Set([...result.body.held, ...result.body.missing]);
      const ready = orders.filter(
        (o) => !blocked.has(o.orderId) && !held.has(o.orderId),
      );
      const local = await readState();
      const next = planEvidence(ready, result.body.gaps, local);
      for (const id of result.body.held)
        if (typeof id === "string" && Object.hasOwn(states, id))
          states[id] = "Review";
      for (const id of result.body.missing) {
        if (
          typeof id !== "string" ||
          !Object.hasOwn(states, id) ||
          states[id] === "Review"
        )
          continue;
        const last = local.captures.find((record) => record.orderId === id);
        if (last?.outcome === "failed" && last.detail === "unsupported_payment")
          states[id] = "Payment needs review";
        else if (states[id] !== "Failed" && states[id] !== "Retry later")
          states[id] = "Pending";
      }
      Object.assign(states, next.statuses);
      return next;
    };
    const initial = await plan(readAgain);
    if (!initial) return;
    let count = 0;
    for (const job of initial.jobs) {
      if (count >= MAX_HISTORY_DETAILS || !(await approved())) break;
      const allowed = async () => {
        const a = (await readState()).approvals.amazon;
        return (
          !!a?.evidence?.[job.kind] &&
          !!a.wholeFoods === !!approvals.amazon?.wholeFoods &&
          (await approved())
        );
      };
      if (!(await allowed())) continue;
      const key =
        job.kind +
        ":" +
        (await sha256(
          job.kind === "gift_card" ? job.ids.toSorted().join(",") : job.url,
        ));
      if (!(await updateCaptureAttempts(connection, key, true))) continue;
      if (!(await activeGrant(connection, signal)).active || !(await allowed()))
        return;
      count++;
      for (const id of job.ids)
        if (states[id] !== "Review") states[id] = "Enriching";
      await progress(
        summarizeChecks(states).message +
          " · " +
          job.kind.replace("_", " ") +
          " " +
          count +
          "/" +
          Math.min(MAX_HISTORY_DETAILS, initial.jobs.length),
        states,
        String(count),
      );
      const proceed = await withHistoryDetail(
        tab.windowId,
        job.url,
        signal,
        async (detailTab, lifetime, landed) => {
          if (!(await allowed())) return false;
          const result = await inspectSupportingPage(detailTab, landed, {
            signal: lifetime,
            ids: job.ids,
            allowed,
          });
          return result === "saved" || result === "empty" || result === "held";
        },
      );
      for (const id of job.ids)
        if (states[id] === "Enriching") states[id] = "Pending";
      if (!proceed) {
        interrupted = true;
        break;
      }
    }
    if (count) await plan(true);
  };
  let interrupted = false;
  let failed = false;
  const finish = async () => {
    if (!(await approved())) return;
    if (interrupted || failed) {
      for (const id in states)
        if (["Reading", "Queued", "Enriching"].includes(states[id] ?? ""))
          states[id] = "Retry later";
      return progress(
        failed
          ? "List check failed. Revisit this page to retry."
          : "Check paused. A page did not finish or changed. Revisit the list to retry.",
        states,
        "!",
      );
    }
    if (
      body.gaps &&
      Object.values(approvals.amazon?.evidence ?? {}).some(Boolean)
    ) {
      for (const id in states)
        if (["Reading", "Queued", "Enriching"].includes(states[id] ?? ""))
          states[id] = "Pending";
      const { message, badge } = summarizeChecks(states);
      return progress(message, states, badge);
    }
    for (const id in states)
      if (states[id] === "Queued" || states[id] === "Reading")
        states[id] = "Retry later";
    const values = Object.values(states);
    const saved = values.filter(
      (v) => v === "Saved" || v === "Already saved",
    ).length;
    const review = values.filter(
      (v) => v === "Review" || v === "Payment needs review",
    ).length;
    const waiting = values.length - saved - review;
    await progress(
      [
        saved + " of " + values.length + " receipts saved",
        review ? review + " need review" : "",
        waiting ? waiting + " pending" : "",
      ]
        .filter(Boolean)
        .join(" · "),
      states,
      waiting || review ? "!" : "✓",
    );
  };
  if (!candidates.length && !body.gaps?.length) return finish();
  await progress("Summaries saved. Checking missing receipts…", states);
  backfill = backfill
    .then(async () => {
      let opened = 0;
      for (const order of candidates) {
        if (opened === MAX_HISTORY_DETAILS) break;
        if (!(await approved())) return;
        // Let an in-flight direct capture finish before opening the receipt.
        await pending.get(order.orderId);
        if (
          !(await retailerEnabled(amazon, order.url)) ||
          !(await activeGrant(connection, signal)).active ||
          !(await approved()) ||
          !(await retailerEnabled(amazon, order.url))
        )
          return;
        const linksOnly = !missing.has(order.orderId);
        if (
          linksOnly &&
          !needsLinks(
            order,
            body.gaps?.find((g) => g.orderId === order.orderId),
            (await readState()).approvals.amazon?.evidence,
          )
        )
          continue;
        if (
          !(await updateCaptureAttempts(
            connection,
            linksOnly ? "links:" + order.orderId : order.orderId,
            true,
          ))
        )
          continue;
        opened++;
        states[order.orderId] = "Reading";
        await progress(
          "Reading receipt " +
            opened +
            " of " +
            Math.min(MAX_HISTORY_DETAILS, candidates.length) +
            "…",
          states,
          String(opened),
        );
        const startedAt = Date.now();
        const proceed = await withHistoryDetail(
          tab.windowId,
          order.url,
          signal,
          async (detailTab, lifetime, landed) => {
            const captured =
              linksOnly ||
              (await captureOnce(detailTab, landed, "history", lifetime));
            const evidence = (await readState()).approvals.amazon?.evidence;
            if (
              captured &&
              !lifetime.aborted &&
              (evidence?.shipment || evidence?.return) &&
              (await approved()) &&
              (await retailerEnabled(amazon, order.url))
            ) {
              const [scan] = await chrome.scripting.executeScript({
                target: { tabId: detailTab },
                func: (expected: string) =>
                  location.href === expected &&
                  !document.querySelector(
                    '#ap_signin_form, input[name="captchaGuess"], #captchacharacters',
                  )
                    ? Array.from(
                        document.querySelectorAll<HTMLAnchorElement>(
                          'a[href*="/progress-tracker/"],a[href*="/ship-track"],a[href*="/returns/"]',
                        ),
                      )
                        .filter((a) => a.checkVisibility())
                        .map((a) => a.href)
                        .slice(0, 25)
                    : null,
                args: [await managedUrl(detailTab, landed)],
              });
              if (!scan?.result) return false;
              order.links.push(...scan.result);
            }
            return captured && !lifetime.aborted;
          },
        );
        if (linksOnly) {
          states[order.orderId] = "Partial";
          if (!proceed) {
            interrupted = true;
            return;
          }
          continue;
        }
        const record = (await readState()).captures.find(
          (r) => r.orderId === order.orderId && Date.parse(r.at) >= startedAt,
        );
        states[order.orderId] = !record
          ? "Retry later"
          : sent(record)
            ? "Saved"
            : record.detail === "unsupported_payment"
              ? "Payment needs review"
              : record.outcome === "refused"
                ? "Review"
                : "Failed";
        if (!proceed) {
          interrupted = true;
          return;
        }
      }
      await enrich(opened > 0);
    })
    // A managed tab can disappear between the ownership check and injection.
    // Finish the current list so its active rows never look like running jobs.
    .catch(() => {
      failed = true;
    })
    .then(finish);
  const work = backfill;
  backfill = work.catch(() => {});
  await work;
}

async function inspectSupportingPage(
  tabId: number,
  url: string,
  managed?: {
    signal: AbortSignal;
    ids: string[];
    allowed: () => Promise<boolean>;
  },
) {
  const page = evidencePage(url);
  if (!page) return;
  const state = await readState();
  const { approvals, connection } = state;
  const access = approvals.amazon;
  if (!connection || connection.refusedAt || !access?.evidence?.[page.kind])
    return;
  const orders = knownOrders(page, state, managed?.ids);
  if (!orders.length) return;
  const active = async () => {
    const { approvals: current } = await readState();
    return (
      (!managed || (!managed.signal.aborted && (await managed.allowed()))) &&
      current.amazon?.evidence?.[page.kind] &&
      !!current.amazon.wholeFoods === !!access.wholeFoods &&
      (await permission(amazon)) &&
      (await connected(connection)) &&
      (await stillOn(tabId, url, !!managed)) &&
      !managed?.signal.aborted
    );
  };
  if (
    !(await active()) ||
    !(await activeGrant(connection, managed?.signal)).active ||
    !(await active())
  )
    return;
  const [read] = await chrome.scripting.executeScript({
    target: { tabId },
    func: collectPageEvidence,
    args: [managed ? await managedUrl(tabId, url) : url, page, orders],
  });
  if (!(await active())) return;
  if (!read?.result) return;
  const items = await normalizeFacts(read.result, parsePrintedUsd);
  if (!(await active())) return;
  if (!items.length) {
    await reportPage(tabId, "No matching details found.", "");
    return "empty" as const;
  }
  const { response, body } = await request(
    connection,
    "evidence",
    managed?.signal,
    {
      version: 1,
      items,
    },
  );
  if (!(await active())) return;
  if (TERMINAL_REFUSALS.has(body.error ?? ""))
    return stopRevoked(connection, body.message ?? "Reconnect to Cubby.");
  if (
    !response.ok ||
    typeof body.held !== "number" ||
    typeof body.saved !== "number" ||
    typeof body.replayed !== "number"
  )
    return reportPage(tabId, "Cubby could not verify these details.", "!");
  const message = [
    body.saved && body.saved + " saved",
    body.replayed && body.replayed + " already saved",
    body.held && body.held + " unverified",
  ]
    .filter(Boolean)
    .join(" · ");
  await reportPage(tabId, message, body.held ? "!" : "✓");
  return body.held ? ("held" as const) : ("saved" as const);
}
async function reportPage(tabId: number, message: string, badge: string) {
  await chrome.storage.session.set({ ["evidence:" + tabId]: message });
  await chrome.action.setBadgeText({ tabId, text: badge }).catch(() => {});
}
function inspectTab(tabId: number, tab: chrome.tabs.Tab) {
  const url = tab.url;
  if (!url) return;
  if (isOrderHistory(url)) {
    if (histories.has(tabId)) return;
    const run = new AbortController();
    histories.set(tabId, run);
    void captureHistory(tabId, tab, url, run.signal)
      .catch(async (error: unknown) => {
        if (!run.signal.aborted)
          await historyProgress(tabId, run.signal)(
            error instanceof Error && error.name === "TimeoutError"
              ? "Cubby timed out. Revisit this list to retry."
              : "List check failed. Revisit this page to retry.",
            {},
            "!",
          );
      })
      .finally(() => {
        if (histories.get(tabId) === run) histories.delete(tabId);
      });
  } else if (retailerForOrderPage(url)) {
    void ignoreHistoryDetail(tabId, tab.active)
      .then((ignore) => {
        if (!ignore) return captureOnce(tabId, url);
      })
      .catch(() => {});
  } else if (tab.status === "complete" && evidencePage(url)) {
    void ignoreHistoryDetail(tabId, tab.active)
      .then((ignore) =>
        ignore ? undefined : inspectSupportingPage(tabId, url),
      )
      .catch(async () => {
        if (await stillOn(tabId, url))
          await reportPage(tabId, "Could not check this page.", "!");
      });
  }
}

function stopHistory(tabId: number) {
  histories.get(tabId)?.abort();
  histories.delete(tabId);
  void chrome.storage.session.remove(["history:" + tabId, "evidence:" + tabId]);
}

// A worker upgrade, a restored tab or a late-rendered list can miss the
// original load event. Recover automatically without repeating a recent scan.
async function resumeHistory(tabId?: number) {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (
    tab?.id === undefined ||
    (tabId !== undefined && tab.id !== tabId) ||
    !isOrderHistory(tab.url) ||
    tab.pendingUrl ||
    histories.has(tab.id)
  )
    return;
  const key = "history:" + tab.id;
  const last = (await chrome.storage.session.get(key))[key] as
    | { updatedAt: number }
    | undefined;
  if (last && Date.now() - last.updatedAt < 60_000) return;
  inspectTab(tab.id, tab);
}
chrome.runtime.onInstalled.addListener(() => void resumeHistory());
chrome.tabs.onActivated.addListener(({ tabId }) => void resumeHistory(tabId));
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.url || changeInfo.status === "loading") stopHistory(tabId);
  if (changeInfo.status === "complete") inspectTab(tabId, tab);
  else if (
    (changeInfo.url || changeInfo.status === "loading") &&
    isOrderHistory(tab.url) &&
    tab.active
  )
    setTimeout(() => void resumeHistory(tabId), 1200);
});
chrome.tabs.onRemoved.addListener((tabId) => {
  stopHistory(tabId);
  void forgetHistoryDetail(tabId).catch(() => {});
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || !("approvals" in changes || "connection" in changes))
    return;
  const previous = (
    changes.approvals?.oldValue as ExtensionState["approvals"] | undefined
  )?.amazon;
  const current = (
    changes.approvals?.newValue as ExtensionState["approvals"] | undefined
  )?.amazon;
  if (
    changes.approvals &&
    previous &&
    current &&
    previous.wholeFoods === current.wholeFoods &&
    !changes.connection
  ) {
    // Evidence access is rechecked for every page. Let an in-flight receipt
    // finish instead of charging an attempt each time a checkbox changes.
    void chrome.tabs
      .query({ active: true, currentWindow: true })
      .then(([tab]) => {
        if (tab?.id === undefined || !tab.url) return;
        if (isOrderHistory(tab.url)) {
          inspectTab(tab.id, tab);
          return;
        }
        const page = evidencePage(tab.url);
        if (
          page &&
          !previous.evidence?.[page.kind] &&
          current.evidence?.[page.kind]
        )
          inspectTab(tab.id, tab);
      });
    return;
  }
  for (const id of histories.keys()) stopHistory(id);
  if (current || changes.connection?.newValue) {
    void chrome.tabs
      .query({ active: true, currentWindow: true })
      .then(([tab]) => {
        if (tab?.id === undefined) return;
        if (
          isOrderHistory(tab.url) ||
          (tab.status === "complete" &&
            current &&
            (!previous || (current.wholeFoods && !previous.wholeFoods)))
        )
          inspectTab(tab.id, tab);
      })
      .catch(() => {});
  }
});

chrome.runtime.onMessage.addListener((message, _sender, reply) => {
  if (
    message &&
    typeof message === "object" &&
    "checkHistory" in message &&
    typeof message.checkHistory === "number"
  ) {
    void resumeHistory(message.checkHistory).then(
      () => reply(true),
      () => reply(false),
    );
    return true;
  }
  if (!message || typeof message !== "object" || !("retryOrder" in message))
    return;
  void (async () => {
    const [tab] = await chrome.tabs.query({
      active: true,
      currentWindow: true,
    });
    if (
      tab?.id === undefined ||
      !tab.url ||
      !orderNumber(tab.url) ||
      orderNumber(tab.url) !== message.retryOrder
    )
      return false;
    const { captures } = await readState();
    if (
      captures.find((record) => record.orderId === message.retryOrder)
        ?.outcome !== "failed"
    )
      return false;
    await captureOnce(tab.id, tab.url, "retry");
    return true;
  })().then(reply, () => reply(false));
  return true;
});

chrome.permissions.onRemoved.addListener((removed) => {
  if (
    !amazon.originPatterns.some((pattern) => removed.origins?.includes(pattern))
  )
    return;
  for (const id of histories.keys()) stopHistory(id);
  void updateApprovals(async (next) => {
    for (const key of Object.keys(next) as RetailerKey[])
      if (!(await permission(retailerByKey(key)))) delete next[key];
  });
});
