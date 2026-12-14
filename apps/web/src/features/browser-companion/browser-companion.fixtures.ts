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
import type { QueryClient } from "@tanstack/react-query";

import { browserCompanion } from "~/integrations/tanstack-query/generated/domains/browserCompanion.gen";
import { invalidateOperationTags } from "~/integrations/tanstack-query/operation-cache";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import type { OperationWireValue } from "~/lib/operation-result";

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

interface CaptureCall {
  operation: string;
  input: unknown;
}

let restoreDispatch: (() => void) | null = null;

const WRITES = [
  browserCompanion.createGrant,
  browserCompanion.revokeGrant,
  browserCompanion.updateSettings,
  browserCompanion.resumeHandoff,
];

/** Undo `stubCaptureServer`; call before the harness is disposed. */
export function restoreCaptureServer() {
  restoreDispatch?.();
  restoreDispatch = null;
}

/**
 * A stand-in for the `browserCompanion` operations: it answers from `state`
 * and applies each write to it. The app's root MutationCache invalidates each
 * write's tags; the test harness has no such cache, so the stub invalidates
 * the same tags itself.
 * Install it after the harness, whose own dispatch refuses every operation.
 */
export function stubCaptureServer(
  harness: { queryClient: QueryClient },
  initial: BrowserCompanionOverview,
) {
  const state = structuredClone(initial);
  const calls: CaptureCall[] = [];
  const answer = (operation: string, input: unknown): unknown => {
    switch (operation) {
      case "browserCompanion.overview":
        return structuredClone(state);
      case "browserCompanion.createGrant": {
        const created = grant({
          id: "00000000-0000-4000-8000-000000000099",
          deviceLabel: (input as { deviceLabel: string }).deviceLabel,
          grantedOrigins: [],
          lastSeenAt: null,
          createdAt: "2026-12-13T10:00:00.000Z",
        });
        state.grants.push(created);
        return { grant: created, connectionCode: "cubby-test-connection-code" };
      }
      case "browserCompanion.revokeGrant": {
        const { grantId } = input as { grantId: string };
        const target = state.grants.find((entry) => entry.id === grantId);
        if (target) target.revokedAt = "2026-12-13T11:00:00.000Z";
        return { revoked: Boolean(target) };
      }
      case "browserCompanion.updateSettings":
        Object.assign(state.settings, input);
        return structuredClone(state.settings);
      case "browserCompanion.resumeHandoff": {
        const { coordinationId } = input as { coordinationId: string };
        state.handoffs = state.handoffs.filter(
          (entry) => entry.id !== coordinationId,
        );
        return { resumed: true };
      }
      default:
        throw new Error(`Unexpected operation: ${operation}`);
    }
  };
  restoreCaptureServer();
  restoreDispatch = overrideOperationDispatch(async (operation, input) => {
    calls.push({ operation, input });
    const data = answer(operation, input) as OperationWireValue;
    const write = WRITES.find((descriptor) => descriptor.id === operation);
    if (write)
      void invalidateOperationTags(
        harness.queryClient,
        write.invalidates(input as never),
      );
    return { ok: true, data };
  });
  return {
    state,
    writes: () =>
      calls.filter((call) => call.operation !== "browserCompanion.overview"),
  };
}
