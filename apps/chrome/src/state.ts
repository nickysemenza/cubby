import type { EvidenceAccess } from "./page-evidence.ts";
import type { RetailerKey } from "./retailers.ts";

/** The member connection is kept in `chrome.storage.local`. */
export type Connection = {
  origin: string;
  token: string;
  /** Set once Cubby refuses the key; capture stays off until reconnected. */
  refusedAt: string | null;
  refusal: string | null;
};

export type CaptureRecord = {
  retailer: RetailerKey;
  orderId: string;
  at: string;
  /** SHA-256 of the facts sent; an unchanged revisit is not sent again. */
  fingerprint: string;
  outcome: "ingested" | "replayed" | "skipped_unchanged" | "refused" | "failed";
  detail: string;
  products?: string[];
  previews?: { title: string; imageUrl?: string }[];
  total?: number | null;
  kind?: string;
  productCount?: number;
};

export type KnownOrder = Pick<CaptureRecord, "kind" | "products" | "orderId">;
export type ExtensionState = {
  connection: Connection | null;
  approvals: Partial<
    Record<
      RetailerKey,
      { approvedAt: string; wholeFoods?: boolean; evidence?: EvidenceAccess }
    >
  >;
  captures: CaptureRecord[];
  summaries: KnownOrder[];
};

const MAX_CAPTURES = 50;

export async function readState(): Promise<ExtensionState> {
  const stored = await chrome.storage.local.get([
    "connection",
    "approvals",
    "captures",
    "summaries",
  ]);
  return {
    connection: (stored["connection"] as Connection | undefined) ?? null,
    approvals:
      (stored["approvals"] as ExtensionState["approvals"] | undefined) ?? {},
    summaries: (stored["summaries"] as KnownOrder[] | undefined) ?? [],
    captures: (stored["captures"] as CaptureRecord[] | undefined) ?? [],
  };
}

export async function writeConnection(connection: Connection | null) {
  return writeInOrder(async () => {
    const current = await readState();
    if (connection?.refusedAt && current.connection?.token !== connection.token)
      return;
    if (
      current.connection?.token !== connection?.token ||
      current.connection?.origin !== connection?.origin
    ) {
      await chrome.storage.local.remove([
        "captures",
        "summaries",
        "approvals",
        "connection",
        "captureAttempts",
      ]);
    }
    if (connection) await chrome.storage.local.set({ connection });
  });
}

export function updateApprovals(
  edit: (approvals: ExtensionState["approvals"]) => void | Promise<void>,
  expected?: Connection | null,
) {
  return writeInOrder(async () => {
    const { connection, approvals } = await readState();
    if (
      expected !== undefined &&
      (expected?.token !== connection?.token ||
        expected?.origin !== connection?.origin)
    )
      return;
    await edit(approvals);
    await chrome.storage.local.set({ approvals });
  });
}

// The popup can change accounts while the worker finishes a receipt.
function writeInOrder<T>(write: () => Promise<T>) {
  return navigator.locks.request("capture-state", write);
}

// Cards can identify a product even when Cubby has the full receipt from a
// different device. Keep only identifiers, never the URLs or preview text.
export function rememberSummaries(
  connection: Connection,
  rows: KnownOrder[],
  held: Set<string>,
) {
  return writeInOrder(async () => {
    const state = await readState();
    if (
      state.connection?.token !== connection.token ||
      state.connection.refusedAt
    )
      return;
    const ids = new Set(rows.map((r) => r.orderId));
    const summaries = rows
      .filter((r) => !held.has(r.orderId))
      .map(({ orderId, kind, products }) => ({ orderId, kind, products }));
    await chrome.storage.local.set({
      summaries: [
        ...summaries,
        ...state.summaries.filter((r) => !ids.has(r.orderId)),
      ].slice(0, MAX_CAPTURES),
    });
  });
}
export function appendCapture(source: Connection, record: CaptureRecord) {
  return writeInOrder(async () => {
    const { captures, connection } = await readState();
    if (
      connection?.token !== source.token ||
      connection.origin !== source.origin
    )
      return;
    await chrome.storage.local.set({
      captures: [record, ...captures].slice(0, MAX_CAPTURES),
    });
  });
}

type Attempt = {
  version: string;
  firstAt: number;
  lastAt: number;
  count: number;
};
const ATTEMPT_WINDOW = 24 * 60 * 60_000;
const ATTEMPT_COOLDOWN = 60_000;
const MAX_ATTEMPTS = 3;
const MAX_RECENT_FAILED_ORDERS = 500;

/** Reserve before automatically opening a receipt. A successful capture clears
 * the reservation, including a successful dedupe or a server replay. */
export function updateCaptureAttempts(
  connection: Connection,
  orderId: string,
  reserve: boolean,
) {
  return writeInOrder(async () => {
    const stored = await chrome.storage.local.get([
      "connection",
      "captureAttempts",
    ]);
    const latest = stored["connection"] as Connection | undefined;
    if (
      latest?.token !== connection.token ||
      latest.origin !== connection.origin ||
      latest.refusedAt
    )
      return false;

    const now = Date.now();
    const attempts =
      (stored["captureAttempts"] as Record<string, Attempt> | undefined) ?? {};
    const prior = attempts[orderId];
    if (!reserve) {
      if (prior) {
        delete attempts[orderId];
        await chrome.storage.local.set({ captureAttempts: attempts });
      }
      return true;
    }
    const version = chrome.runtime.getManifest().version;
    const current =
      prior && prior.version === version && now - prior.firstAt < ATTEMPT_WINDOW
        ? prior
        : null;
    if (
      current &&
      (current.count >= MAX_ATTEMPTS || now - current.lastAt < ATTEMPT_COOLDOWN)
    )
      return false;

    const recent = Object.entries(attempts)
      .filter(
        ([id, attempt]) =>
          id !== orderId && now - attempt.firstAt < ATTEMPT_WINDOW,
      )
      .sort(([, left], [, right]) => right.lastAt - left.lastAt)
      .slice(0, MAX_RECENT_FAILED_ORDERS - 1);
    await chrome.storage.local.set({
      captureAttempts: Object.fromEntries([
        ...recent,
        [
          orderId,
          {
            version,
            firstAt: current?.firstAt ?? now,
            lastAt: now,
            count: (current?.count ?? 0) + 1,
          },
        ],
      ]),
    });
    return true;
  });
}

const CONNECTION_PREFIX = "cubbycap1";
const TOKEN_PATTERN = /^cct_[A-Za-z0-9_-]{43}$/u;

/** `cubbycap1.<base64url origin>.<token>`, as Cubby's settings issue it. */
export function parseConnectionCode(
  code: string,
): { origin: string; token: string } | null {
  const [prefix, encodedOrigin, token, ...rest] = code.trim().split(".");
  if (
    prefix !== CONNECTION_PREFIX ||
    !encodedOrigin ||
    !token ||
    rest.length > 0 ||
    !TOKEN_PATTERN.test(token)
  )
    return null;
  try {
    const decoded = atob(
      encodedOrigin.replaceAll("-", "+").replaceAll("_", "/"),
    );
    const url = new URL(decoded);
    // Cubby itself must be https, except a local development server.
    const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
    if (
      url.origin !== decoded ||
      (url.origin !== "https://cubby.nickysemenza.com" &&
        !(local && ["https:", "http:"].includes(url.protocol)))
    )
      return null;
    return { origin: url.origin, token };
  } catch {
    return null;
  }
}
