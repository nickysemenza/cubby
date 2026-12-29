import type { WebFetchAttemptInput } from "@cubby/schemas/web-fetch";
import { describe, expect, it, vi } from "vite-plus/test";

import type {
  ExternalAccountGateOutcome,
  ExternalAccountReservation,
  ExternalAccountState,
} from "~/server/generic/external-account/rpc";

import {
  isParcelCapMessage,
  ParcelClient,
  PARCEL_ADD_QUOTA,
  PARCEL_READ_QUOTA,
  type ParcelAccountPort,
} from "./client";

const API_KEY = "synthetic-parcel-key-0123456789abcdef";

function fakeAccount(reservation?: ExternalAccountReservation) {
  let state: ExternalAccountState = {
    provider: "parcel",
    connected: true,
    hasCredentials: true,
    accountLabel: null,
    meta: { recentDeliveryCount: 12 },
    updatedAt: null,
  };
  const outcomes: ExternalAccountGateOutcome[] = [];
  const reserved: string[] = [];
  /** What the account object would store as `rate_gate.lastErrorDetail`. */
  let lastErrorDetail: string | null = null;
  const account: ParcelAccountPort = {
    getAccountState: async () => state,
    patchAccountMeta: async ({ patch }) => {
      const meta = { ...state.meta };
      for (const [key, value] of Object.entries(patch))
        if (value === null) delete meta[key];
        else meta[key] = value;
      state = { ...state, meta };
      return state;
    },
    reserveQuota: async ({ quotas }) => {
      reserved.push(...quotas.map((quota) => quota.bucketKey));
      return (
        reservation ?? {
          ok: true,
          quotas: [],
          credentials: { apiKey: API_KEY },
        }
      );
    },
    reportGateOutcome: async (outcome) => {
      outcomes.push(outcome);
      if (outcome.kind !== "ok" && outcome.detail)
        lastErrorDetail = outcome.detail;
      return {
        provider: "parcel",
        connected: true,
        status: "open",
        retryAt: null,
        streak: 0,
        upstream429Count: 0,
        localDeferralCount: 0,
        lastErrorDetail: null,
        updatedAt: null,
      };
    },
    getQuotaStatus: async () => [],
  };
  return {
    account,
    outcomes,
    reserved,
    state: () => state,
    lastErrorDetail: () => lastErrorDetail,
  };
}

function harness(
  respond: (request: Request) => Response | Promise<Response>,
  reservation?: ExternalAccountReservation,
) {
  const fake = fakeAccount(reservation);
  const attempts: WebFetchAttemptInput[] = [];
  const requests: Request[] = [];
  const upstream = vi.fn(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      requests.push(request.clone());
      return respond(request);
    },
  );
  const client = new ParcelClient(fake.account, upstream, async (attempt) => {
    attempts.push(attempt);
  });
  return { ...fake, client, attempts, requests, upstream };
}

describe("ParcelClient", () => {
  it("rejects an all-malformed delivery list as a key probe without changing the gate", async () => {
    const h = harness(() => Response.json({ success: true, deliveries: [{}] }));
    expect(await h.client.probeKey(API_KEY)).toMatchObject({
      kind: "failed",
      httpStatus: 200,
    });
    expect(h.outcomes).toEqual([]);
    expect(h.reserved).toEqual([]);
  });

  it("reads recent deliveries under the hourly quota and traces without the key", async () => {
    const h = harness(() =>
      Response.json({
        success: true,
        deliveries: [
          {
            carrier_code: "usps",
            status_code: 2,
            tracking_number: "9400100000000000000001",
            events: [],
          },
        ],
      }),
    );
    const result = await h.client.pullRecentDeliveries();
    expect(result).toMatchObject({ kind: "ok", malformed: 0 });
    expect(h.reserved).toEqual([PARCEL_READ_QUOTA.bucketKey]);
    expect(h.requests[0]?.url).toBe(
      "https://api.parcel.app/external/deliveries/?filter_mode=recent",
    );
    expect(h.requests[0]?.headers.get("api-key")).toBe(API_KEY);
    expect(h.attempts).toHaveLength(1);
    expect(h.attempts[0]).toMatchObject({
      caller: "tracking_api",
      host: "api.parcel.app",
      httpStatus: 200,
      outcome: "ok",
    });
    expect(JSON.stringify(h.attempts)).not.toContain(API_KEY);
    expect(h.outcomes).toEqual([{ kind: "ok" }]);
  });

  it("redacts the key even when Parcel echoes it back in an error", async () => {
    const h = harness(() =>
      Response.json(
        { success: false, error_message: `Invalid api-key ${API_KEY}` },
        { status: 401 },
      ),
    );
    const result = await h.client.pullRecentDeliveries();
    expect(result).toMatchObject({ kind: "failed", httpStatus: 401 });
    expect(JSON.stringify(result)).not.toContain(API_KEY);
    expect(JSON.stringify(h.attempts)).not.toContain(API_KEY);
    expect(h.attempts[0]?.outcome).toBe("auth_wall");
    expect(h.outcomes[0]).toMatchObject({
      kind: "rate_limited",
      upstream: false,
    });
  });

  it("reports an upstream 429 to the provider gate", async () => {
    const h = harness(
      () =>
        new Response("slow down", {
          status: 429,
          headers: { "Retry-After": "120" },
        }),
    );
    expect(await h.client.pullRecentDeliveries()).toMatchObject({
      kind: "failed",
      httpStatus: 429,
    });
    expect(h.outcomes[0]).toMatchObject({
      kind: "rate_limited",
      upstream: true,
      retryAfterMs: 120_000,
    });
  });

  it("never calls Parcel when the account object refuses the reservation", async () => {
    const h = harness(() => Response.json({}), {
      ok: false,
      reason: "quota_exhausted",
      bucketKey: PARCEL_ADD_QUOTA.bucketKey,
      retryAfterMs: 60_000,
      quotas: [],
    });
    expect(
      await h.client.addDelivery({
        trackingNumber: "9400100000000000000001",
        carrierCode: "usps",
        description: "Cubby SHP-SYNTH",
      }),
    ).toEqual({
      kind: "deferred",
      reason: "quota_exhausted",
      retryAfterMs: 60_000,
    });
    expect(h.upstream).not.toHaveBeenCalled();
  });

  it("adds a delivery without a push confirmation under the daily quota", async () => {
    const h = harness(() => Response.json({ success: true }));
    expect(
      await h.client.addDelivery({
        trackingNumber: "9400100000000000000001",
        carrierCode: "usps",
        description: "Cubby SHP-SYNTH",
        entity: { type: "shipment", id: "SHP-SYNTH" },
      }),
    ).toEqual({ kind: "registered" });
    expect(h.reserved).toEqual([PARCEL_ADD_QUOTA.bucketKey]);
    expect(await h.requests[0]?.json()).toEqual({
      tracking_number: "9400100000000000000001",
      carrier_code: "usps",
      description: "Cubby SHP-SYNTH",
      send_push_confirmation: false,
    });
    expect(h.attempts[0]).toMatchObject({
      entityType: "shipment",
      entityId: "SHP-SYNTH",
    });
    expect(JSON.stringify(h.attempts)).not.toContain(API_KEY);
  });

  it("marks a format refusal rejected without touching the gate", async () => {
    const h = harness(() =>
      Response.json(
        {
          success: false,
          error_message: "Unsupported carrier for this number.",
        },
        { status: 400 },
      ),
    );
    expect(
      await h.client.addDelivery({
        trackingNumber: "SYNTH0001",
        carrierCode: "usps",
        description: "Cubby SHP-SYNTH",
      }),
    ).toEqual({
      kind: "rejected",
      detail: "Unsupported carrier for this number.",
    });
    expect(h.outcomes).toEqual([]);
  });

  it("pauses auto-add when Parcel's delivery store is full", async () => {
    const h = harness(() =>
      Response.json(
        {
          success: false,
          error_message: "You can't have more than 200 deliveries stored.",
        },
        { status: 400 },
      ),
    );
    const result = await h.client.addDelivery({
      trackingNumber: "9400100000000000000001",
      carrierCode: "usps",
      description: "Cubby SHP-SYNTH",
    });
    expect(result.kind).toBe("cap_reached");
    expect(h.state().meta).toMatchObject({
      recentDeliveryCount: 12,
      capReachedAtMs: expect.any(Number),
    });
  });
});

describe("ParcelClient credential and envelope hygiene", () => {
  const add = (h: ReturnType<typeof harness>, carrierCode = "usps") =>
    h.client.addDelivery({
      trackingNumber: "9400100000000000000001",
      carrierCode,
      description: "Cubby SHP-SYNTH",
    });
  const leaks = (h: ReturnType<typeof harness>, result: unknown) =>
    [
      JSON.stringify(result),
      JSON.stringify(h.attempts),
      JSON.stringify(h.outcomes),
      String(h.lastErrorDetail()),
    ].filter((text) => text.includes(API_KEY));

  it("keeps the key out of lastErrorDetail, every trace field and the result on an echoed 401", async () => {
    const h = harness(() =>
      Response.json(
        {
          success: false,
          error_message: `Invalid api-key ${API_KEY} (Bearer ${API_KEY})`,
        },
        {
          status: 401,
          headers: { "Content-Type": `text/html; charset=${API_KEY}` },
        },
      ),
    );
    const result = await h.client.pullRecentDeliveries();
    expect(result).toMatchObject({ kind: "failed", httpStatus: 401 });
    expect(h.lastErrorDetail()).toContain("[redacted]");
    expect(leaks(h, result)).toEqual([]);
    expect(h.attempts[0]?.contentType).toBe("text/html");
  });

  it("checks a pasted key without spending stored quota, touching the gate or echoing it", async () => {
    const pasted = "synthetic-pasted-key-fedcba9876543210";
    const refused = harness(() =>
      Response.json(
        { success: false, error_message: `Unknown key ${pasted}` },
        { status: 401 },
      ),
    );
    const result = await refused.client.probeKey(pasted);
    expect(result).toMatchObject({ kind: "failed", httpStatus: 401 });
    expect(refused.reserved).toEqual([]);
    expect(refused.outcomes).toEqual([]);
    expect(refused.requests[0]?.headers.get("api-key")).toBe(pasted);
    expect(
      [JSON.stringify(result), JSON.stringify(refused.attempts)].filter(
        (text) => text.includes(pasted),
      ),
    ).toEqual([]);

    const accepted = harness(() =>
      Response.json({ success: true, deliveries: [] }),
    );
    expect(await accepted.client.probeKey(pasted)).toMatchObject({
      kind: "ok",
      deliveries: [],
    });
    expect(accepted.attempts[0]).toMatchObject({
      caller: "tracking_api",
      title: "Parcel key check",
    });
  });

  it("keeps the key out of an add failure and a transport error", async () => {
    const echo = harness(() =>
      Response.json(
        { success: false, error_message: `api_key=${API_KEY} rejected` },
        { status: 403 },
      ),
    );
    const refused = await add(echo);
    expect(leaks(echo, refused)).toEqual([]);
    const thrown = harness(() => {
      throw new Error(`connect failed for ${encodeURIComponent(API_KEY)}`);
    });
    const failed = await add(thrown);
    expect(failed).toMatchObject({ kind: "failed", httpStatus: null });
    expect(leaks(thrown, failed)).toEqual([]);
  });

  it("drops a Content-Type that is not a bare MIME type", async () => {
    const h = harness(
      () =>
        new Response(JSON.stringify({ success: true, deliveries: [] }), {
          headers: { "Content-Type": "application/json <script>x</script>" },
        }),
    );
    expect(await h.client.pullRecentDeliveries()).toMatchObject({ kind: "ok" });
    expect(h.attempts[0]?.httpStatus).toBe(200);
    expect(h.attempts[0]?.contentType).toBeNull();
  });

  it.each([
    ["an HTML page", () => new Response("<html>maintenance</html>")],
    ["an empty object", () => Response.json({})],
    ["a missing success flag", () => Response.json({ deliveries: [] })],
    [
      "a non-array deliveries list",
      () => Response.json({ success: true, deliveries: {} }),
    ],
  ])(
    "treats HTTP 200 with %s as a protocol error on reads",
    async (_, respond) => {
      const h = harness(respond);
      const result = await h.client.pullRecentDeliveries();
      expect(result).toMatchObject({ kind: "failed", httpStatus: 200 });
      expect(h.outcomes).toEqual([]);
      expect(h.attempts[0]?.outcome).toBe("error");
    },
  );

  it.each([
    ["an HTML page", () => new Response("<html>maintenance</html>")],
    ["an empty object", () => Response.json({})],
    ["a missing success flag", () => Response.json({ added: true })],
  ])(
    "treats HTTP 200 with %s as a protocol error on adds",
    async (_, respond) => {
      const h = harness(respond);
      expect(await add(h)).toMatchObject({ kind: "failed", httpStatus: 200 });
      expect(h.outcomes).toEqual([]);
      expect(h.state().meta).toEqual({ recentDeliveryCount: 12 });
    },
  );

  it.each([202, 204])(
    "never reads an HTTP %i as a successful read, key check or add",
    async (status) => {
      const envelope = () =>
        status === 204
          ? new Response(null, { status })
          : Response.json({ success: true, deliveries: [] }, { status });
      const read = harness(envelope);
      expect(await read.client.pullRecentDeliveries()).toMatchObject({
        kind: "failed",
        httpStatus: status,
      });
      const probe = harness(envelope);
      expect(await probe.client.probeKey(API_KEY)).toMatchObject({
        kind: "failed",
        httpStatus: status,
      });
      const added = harness(() =>
        status === 204
          ? new Response(null, { status })
          : Response.json({ success: true }, { status }),
      );
      expect(await add(added)).toMatchObject({
        kind: "failed",
        httpStatus: status,
      });
      expect(added.outcomes).toEqual([]);
    },
  );

  it("treats a list of only unreadable deliveries as a protocol error", async () => {
    const h = harness(() =>
      Response.json({
        success: true,
        deliveries: [{ carrier_code: 7 }, { tracking_number: null }],
      }),
    );
    const result = await h.client.pullRecentDeliveries();
    expect(result).toMatchObject({ kind: "failed", httpStatus: 200 });
    expect(result.kind === "failed" && result.detail).toContain(
      "2 unreadable deliveries",
    );
    expect(h.outcomes).toEqual([]);
  });

  it("refuses amzlus before reserving any quota", async () => {
    const h = harness(() => Response.json({ success: true }));
    expect(await add(h, "AMZLUS")).toMatchObject({ kind: "rejected" });
    expect(h.reserved).toEqual([]);
    expect(h.upstream).not.toHaveBeenCalled();
  });

  it("reads a 429 or 401 as rate or auth even when its wording sounds like the cap", async () => {
    const limited = harness(() =>
      Response.json(
        { success: false, error_message: "Maximum number of deliveries" },
        { status: 429 },
      ),
    );
    expect(await add(limited)).toMatchObject({
      kind: "failed",
      httpStatus: 429,
    });
    expect(limited.state().meta).not.toHaveProperty("capReachedAtMs");
    const auth = harness(() =>
      Response.json(
        { success: false, error_message: "Too many deliveries" },
        { status: 401 },
      ),
    );
    expect(await add(auth)).toMatchObject({ kind: "failed", httpStatus: 401 });
    expect(auth.outcomes[0]).toMatchObject({
      kind: "rate_limited",
      retryAfterMs: 6 * 3_600_000,
      upstream: false,
    });
  });

  it("clears a confirmed cap after a stored add", async () => {
    const h = harness(() => Response.json({ success: true }));
    await h.account.patchAccountMeta({
      provider: "parcel",
      patch: { capReachedAtMs: 1 },
    });
    expect(await add(h)).toEqual({ kind: "registered" });
    expect(h.state().meta).not.toHaveProperty("capReachedAtMs");
  });
});

describe("isParcelCapMessage", () => {
  it("tells the store cap from request-rate refusals", () => {
    expect(isParcelCapMessage("Maximum number of deliveries reached")).toBe(
      true,
    );
    expect(isParcelCapMessage("Too many deliveries in your account")).toBe(
      true,
    );
    expect(isParcelCapMessage("You can store up to 200 deliveries")).toBe(true);
    expect(isParcelCapMessage("Daily limit of add requests reached")).toBe(
      false,
    );
    expect(isParcelCapMessage("Invalid tracking number")).toBe(false);
    expect(isParcelCapMessage("Rate limit: 20 requests per hour")).toBe(false);
    expect(isParcelCapMessage("Maximum 200 requests reached")).toBe(false);
  });
});
