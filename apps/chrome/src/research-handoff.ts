import {
  productResearchActionOut,
  productResearchHandoff,
  type ProductResearchHandoff,
} from "@cubby/schemas/product-capture-research";

import { matchingResearchTab } from "./member-wait.ts";
import { cubby } from "./api.ts";
import { BROWSER_TARGET } from "./capture-origins.ts";
import { compactPageBundle, type PageProbe } from "./compact-bundle.ts";
import { hasHostPermission, isDenied } from "./config-sync.ts";
import {
  activeGrantId,
  readState,
  RESEARCH_HANDOFFS,
  type Connection,
  writeInOrder,
} from "./state.ts";

const probeResearchPage: (url: string) => PageProbe = compactPageBundle;

const LOCAL_HANDOFF_TTL_MS = 15 * 60 * 1000;
type HandoffKey = { id: string; grantId: string; expiresAt: number };
type OpenHandoff = HandoffKey & { tabId: number; proofUrls: string[] };
type Handoff = OpenHandoff | (HandoffKey & { tabId: null });

async function storedHandoffs(): Promise<Handoff[]> {
  const stored = await chrome.storage.session.get(RESEARCH_HANDOFFS);
  return (stored[RESEARCH_HANDOFFS] as Handoff[] | undefined) ?? [];
}

async function readHandoffs(): Promise<Handoff[]> {
  const waits = await storedHandoffs();
  const active = waits.filter((wait) => wait.expiresAt > Date.now());
  if (active.length === waits.length) return active;
  return writeInOrder(async () => {
    const latest = (await storedHandoffs()).filter(
      (wait) => wait.expiresAt > Date.now(),
    );
    await writeHandoffs(latest);
    return latest;
  });
}

function writeHandoffs(waits: Handoff[]) {
  return chrome.storage.session.set({ [RESEARCH_HANDOFFS]: waits });
}

function retireHandoff({ id, grantId, expiresAt }: OpenHandoff): Handoff {
  return { id, grantId, expiresAt, tabId: null };
}

export async function expireResearchHandoffs() {
  if (BROWSER_TARGET === "chrome")
    await navigator.locks.request(RESEARCH_HANDOFFS, readHandoffs);
}

async function safeForGrant(
  connection: Connection,
  grantId: string,
  url: string,
) {
  const state = await readState();
  const parsed = URL.parse(url);
  return (
    parsed?.protocol === "https:" &&
    !parsed.username &&
    !parsed.password &&
    activeGrantId(connection, state) === grantId &&
    !isDenied(url, state)
  );
}

/** The server supplies a handoff only after an explicit member action on this grant. */
export async function openResearchHandoff(
  connection: Connection,
  grantId: string,
  payload: ProductResearchHandoff | undefined,
) {
  if (!payload || BROWSER_TARGET !== "chrome") return;
  const parsed = productResearchHandoff.safeParse(payload);
  if (!parsed.success) return;
  const { id, openUrl, allowedProofUrls } = parsed.data;
  await navigator.locks.request(RESEARCH_HANDOFFS, async () => {
    if (!(await safeForGrant(connection, grantId, openUrl))) return;
    const waits = await readHandoffs();
    if (waits.some((wait) => wait.id === id && wait.grantId === grantId))
      return;
    const existing = await matchingResearchTab(grantId, allowedProofUrls);
    const tabId =
      existing ??
      (await chrome.tabs.create({ url: "about:blank", active: true })).id;
    if (tabId === undefined) return;
    const key = { id, grantId, expiresAt: Date.now() + LOCAL_HANDOFF_TTL_MS };
    // Register before navigation so passive capture cannot run on a sign-in page.
    const registered = await writeInOrder(async () => {
      if (!(await safeForGrant(connection, grantId, openUrl))) return false;
      await writeHandoffs([
        ...waits,
        { ...key, tabId, proofUrls: allowedProofUrls },
      ]);
      return true;
    });
    if (registered && (await safeForGrant(connection, grantId, openUrl)))
      await chrome.tabs.update(
        tabId,
        existing === undefined ? { url: openUrl } : { active: true },
      );
    else if (existing === undefined)
      await chrome.tabs.remove(tabId).catch(() => {});
  });
}

/** Signal a fresh visit by URL alone. The server restarts its own account-proof read. */
export async function checkResearchHandoff(tabId: number, url: string) {
  if (
    BROWSER_TARGET !== "chrome" ||
    !(await storedHandoffs()).some((wait) => wait.tabId === tabId)
  )
    return false;
  return navigator.locks.request(RESEARCH_HANDOFFS, async () => {
    const waits = await readHandoffs();
    const wait = waits.find((item) => item.tabId === tabId);
    if (!wait || wait.tabId === null) return false;
    const { connection } = await readState();
    const proofUrl = wait.proofUrls.find(
      (allowed) => new URL(allowed).href === url,
    );
    if (
      !connection ||
      !proofUrl ||
      !(await safeForGrant(connection, wait.grantId, proofUrl)) ||
      !(await hasHostPermission(proofUrl))
    )
      return true;
    // The shared address-bound probe returns only the URL and challenge status.
    const [probe] = await chrome.scripting
      .executeScript({
        target: { tabId },
        func: probeResearchPage,
        args: [url],
      })
      .catch(() => []);
    if (probe?.result?.url !== url || probe.result.reason !== null) return true;
    const live = await chrome.tabs.get(tabId).catch(() => null);
    if (
      live?.url !== url ||
      live.pendingUrl ||
      live.status !== "complete" ||
      wait.expiresAt <= Date.now()
    )
      return true;
    const result = await cubby<unknown>(
      connection,
      `research-handoffs/${wait.id}/resume`,
      {
        method: "POST",
        expectedGrantId: wait.grantId,
        body: { url: proofUrl },
      },
    ).catch(() => null);
    const response = productResearchActionOut.safeParse(
      result?.ok && result.body,
    );
    if (response.success && response.data.accepted)
      await retireHandoffTab(tabId);
    return true;
  });
}

function retireHandoffTab(tabId: number) {
  return writeInOrder(async () => {
    const waits = await storedHandoffs();
    if (waits.some((wait) => wait.tabId === tabId))
      await writeHandoffs(
        waits.map((wait) =>
          wait.tabId === tabId ? retireHandoff(wait) : wait,
        ),
      );
  });
}

export async function forgetResearchHandoff(tabId: number) {
  if (BROWSER_TARGET !== "chrome") return;
  await navigator.locks.request(RESEARCH_HANDOFFS, () =>
    retireHandoffTab(tabId),
  );
}
