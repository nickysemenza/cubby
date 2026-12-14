import {
  BROWSER_COMPANION_BUILT_IN_DENIED_DOMAINS,
  DEFAULT_BROWSER_COMPANION_SETTINGS,
  type BrowserCompanionGrantSummary,
  type BrowserCompanionOverview,
  type BrowserHandoff,
  type BrowserPolicyResolution,
  type VendorAccountBrowserPolicy,
} from "@cubby/schemas/browser-companion";
import { testShortcode } from "@cubby/schemas/testing";
import { vi } from "vite-plus/test";

// Synthetic only: invented stores, browsers and ids.
export const SYNTHETIC_ACCOUNT = testShortcode(
  "vendorAccount",
  "synthetic-account",
);

export const resolution = (
  stored: boolean | null,
  fallbackValue: boolean,
): BrowserPolicyResolution => ({
  mode: stored === null ? "inherit" : "explicit",
  storedValue: stored,
  value: stored ?? fallbackValue,
  fallbackValue,
  source: stored === null ? "memberBrowserCompanionSettings" : "vendorAccount",
  matchesFallback: stored === null || stored === fallbackValue,
  canReset: stored !== null,
});

export const grant = (
  overrides: Partial<BrowserCompanionGrantSummary> = {},
): BrowserCompanionGrantSummary => ({
  id: "00000000-0000-4000-8000-000000000001",
  deviceLabel: "Test Laptop Chrome",
  extensionVersion: "0.9.0",
  grantedOrigins: ["https://*.example-store.test/*"],
  createdAt: "2026-12-01T10:00:00.000Z",
  revokedAt: null,
  lastSeenAt: "2026-12-12T10:00:00.000Z",
  lastCaptureAt: null,
  captureCount: 0,
  ...overrides,
});

export const policy = (
  overrides: Partial<VendorAccountBrowserPolicy> = {},
): VendorAccountBrowserPolicy => ({
  vendorAccountId: SYNTHETIC_ACCOUNT,
  vendorId: testShortcode("vendor", "synthetic-vendor"),
  vendorName: "Example Store",
  accountLabel: "Example Store · Test Member",
  vendorDomains: ["example-store.test"],
  siblingDomains: [],
  passiveCapture: resolution(null, true),
  quietBackfill: resolution(null, false),
  backgroundFetch: resolution(null, true),
  health: {
    lastCaptureAt: null,
    needsHumanCount: 0,
    chromePermissionHealthy: true,
  },
  ...overrides,
});

export const handoff = (
  overrides: Partial<BrowserHandoff> = {},
): BrowserHandoff => ({
  id: "00000000-0000-4000-8000-0000000000aa",
  vendorAccountId: SYNTHETIC_ACCOUNT,
  vendorName: "Example Store",
  accountLabel: "Example Store · Test Member",
  targetKind: "order_detail",
  reason: "login_required",
  resumeUrl: "https://www.example-store.test/sign-in",
  createdAt: "2026-12-12T09:00:00.000Z",
  notifiedAt: null,
  ...overrides,
});

export const overview = (
  overrides: Partial<BrowserCompanionOverview> = {},
): BrowserCompanionOverview => ({
  // New members start with nothing approved.
  settings: { ...DEFAULT_BROWSER_COMPANION_SETTINGS },
  builtInDeniedDomains: [...BROWSER_COMPANION_BUILT_IN_DENIED_DOMAINS],
  grants: [],
  vendorAccounts: [],
  handoffs: [],
  ...overrides,
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

interface CaptureCall {
  method: string;
  path: string;
  body: unknown;
}

/**
 * A stand-in for the session capture routes: it answers from `state` and
 * applies each write to it, so a refetch shows what the server would.
 */
export function stubCaptureServer(initial: BrowserCompanionOverview) {
  const state = structuredClone(initial);
  const calls: CaptureCall[] = [];
  const fetchStub = vi.fn(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      const method = init?.method ?? "GET";
      const body = init?.body
        ? (JSON.parse(String(init.body)) as unknown)
        : null;
      calls.push({ method, path, body });
      if (method === "GET" && path === "/api/capture/grants")
        return json(state);
      if (method === "POST" && path === "/api/capture/grants") {
        const created = grant({
          id: "00000000-0000-4000-8000-000000000099",
          deviceLabel: (body as { deviceLabel: string }).deviceLabel,
          grantedOrigins: [],
          lastSeenAt: null,
          createdAt: "2026-12-13T10:00:00.000Z",
        });
        state.grants.push(created);
        return json(
          { grant: created, connectionCode: "cubby-test-connection-code" },
          201,
        );
      }
      const revoke = /^\/api\/capture\/grants\/([^/]+)$/u.exec(path);
      if (method === "DELETE" && revoke) {
        const target = state.grants.find((entry) => entry.id === revoke[1]);
        if (target) target.revokedAt = "2026-12-13T11:00:00.000Z";
        return new Response(null, { status: 204 });
      }
      if (method === "PUT" && path === "/api/capture/settings") {
        Object.assign(state.settings, body);
        return json(state.settings);
      }
      const resume = /^\/api\/capture\/handoffs\/([^/]+)\/resume$/u.exec(path);
      if (method === "POST" && resume) {
        state.handoffs = state.handoffs.filter(
          (entry) => entry.id !== resume[1],
        );
        return json({ resumed: true });
      }
      return json({ message: `Unexpected ${method} ${path}` }, 404);
    },
  );
  vi.stubGlobal("fetch", fetchStub);
  return {
    state,
    writes: () => calls.filter((call) => call.method !== "GET"),
  };
}
