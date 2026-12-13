import { CAPTURE_ORIGINS } from "./capture-origins.ts";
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
  /** SHA-256 of the facts read from the page. */
  fingerprint: string;
  outcome: "ingested" | "replayed" | "refused" | "failed";
  detail: string;
  previews?: { title: string; imageUrl?: string }[];
  total?: number | null;
  kind?: string;
  productCount?: number;
};

export type ExtensionState = {
  connection: Connection | null;
  approvals: Partial<
    Record<RetailerKey, { approvedAt: string; wholeFoods?: boolean }>
  >;
  captures: CaptureRecord[];
};

const MAX_CAPTURES = 50;

export async function readState(): Promise<ExtensionState> {
  const stored = await chrome.storage.local.get([
    "connection",
    "approvals",
    "captures",
  ]);
  const storedConnection =
    (stored["connection"] as Connection | undefined) ?? null;
  const connection =
    storedConnection && isAllowedCaptureOrigin(storedConnection.origin)
      ? storedConnection
      : null;
  return {
    connection,
    approvals:
      (stored["approvals"] as ExtensionState["approvals"] | undefined) ?? {},
    captures: (stored["captures"] as CaptureRecord[] | undefined) ?? [],
  };
}

export async function writeConnection(connection: Connection | null) {
  if (connection && !isAllowedCaptureOrigin(connection.origin))
    throw new Error("Cubby origin is not allowed by this build.");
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

/** Reserve before automatically reading a receipt. A successful capture
 * clears the reservation, including a server replay. */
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
      !isAllowedCaptureOrigin(latest.origin) ||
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

/**
 * Whether `origin` is a Cubby this build was configured for, or a local
 * development server. Checked both when connecting and when restoring saved
 * state, so a build can never send order data to an excluded origin.
 */
export function isAllowedCaptureOrigin(origin: string): boolean {
  try {
    const url = new URL(origin);
    const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
    return (
      url.origin === origin &&
      (CAPTURE_ORIGINS.includes(url.origin) ||
        (local && ["https:", "http:"].includes(url.protocol)))
    );
  } catch {
    return false;
  }
}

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
    if (!isAllowedCaptureOrigin(decoded)) return null;
    return { origin: decoded, token };
  } catch {
    return null;
  }
}
