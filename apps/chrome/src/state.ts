import type { RetailerKey } from "./retailers.ts";

/** Everything the extension keeps, in `chrome.storage.local` only. */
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
  return {
    connection: (stored["connection"] as Connection | undefined) ?? null,
    approvals:
      (stored["approvals"] as ExtensionState["approvals"] | undefined) ?? {},
    captures: (stored["captures"] as CaptureRecord[] | undefined) ?? [],
  };
}

export async function writeConnection(connection: Connection | null) {
  const current = await readState();
  if (current.connection?.token !== connection?.token) {
    await chrome.storage.local.remove(["captures", "approvals", "connection"]);
  }
  if (connection) await chrome.storage.local.set({ connection });
}

export async function writeApprovals(approvals: ExtensionState["approvals"]) {
  await chrome.storage.local.set({ approvals });
}

export async function appendCapture(record: CaptureRecord) {
  const { captures } = await readState();
  await chrome.storage.local.set({
    captures: [record, ...captures].slice(0, MAX_CAPTURES),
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
