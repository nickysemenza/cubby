import { runInDurableObject, SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

// A reserved stub method can intercept authorization before the session runs.
// Also exercise native fetch through the session: Node mocks do not enforce
// Workers' receiver binding. Only the external OpenAI response is synthetic.
describe("ChatGPT authorization RPC", () => {
  it("reaches session validation through the real Durable Object stub", async () => {
    const name = crypto.randomUUID();
    const response = await SELF.fetch(`http://${name}/chatgpt/authorize`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        code: "synthetic-code",
        clientId: "oaiapp_example",
        verifier: "too-short",
        nonce: "synthetic-nonce-value",
        redirectUri: "http://127.0.0.1:12345/auth/callback",
      }),
    });
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("ZodError");
    const plan = env.CHATGPT_PLAN.getByName(name);
    expect(await plan.status()).toMatchObject({ connected: false });
  });

  it("reaches token exchange using native Workers fetch", async () => {
    const name = crypto.randomUUID();
    const response = await SELF.fetch(`http://${name}/chatgpt/authorize`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        code: "synthetic-code",
        clientId: "oaiapp_example",
        verifier: "v".repeat(43),
        nonce: "synthetic-nonce-value",
        redirectUri: "http://127.0.0.1:12345/auth/callback",
      }),
    });
    expect(response.status).toBe(400);
    expect(await response.text()).toContain(
      "OpenAI HTTP 400: synthetic token rejection",
    );
    expect(await env.CHATGPT_PLAN.getByName(name).status()).toMatchObject({
      connected: false,
    });
  });
});

// A local window boundary is only a re-probe time. Reporting it as OpenAI's
// reset gives false usage information; withholding a real hint loses recovery.
describe("ChatGPT plan availability", () => {
  it.each([
    ["", null],
    [',"resets_at":1790838000', "2026-10-01T07:00:00.000Z"],
    [',"resets_in_seconds":3600', "2026-10-01T02:00:00.000Z"],
  ])(
    "separates quota reset hints from the internal probe: %s",
    async (hint, until) => {
      const plan = env.CHATGPT_PLAN.getByName(crypto.randomUUID());
      await runInDurableObject(plan, (_instance, state) =>
        state.storage.put("connection", {
          connected: true,
          clientId: "oaiapp_example",
          subject: "example-subject",
          email: null,
          accessToken: "example-access",
          refreshToken: "example-refresh",
          expiresAt: 0,
        }),
      );
      const refusedAt = Date.parse("2026-10-01T01:00:00.000Z");
      await plan.noteOutcome({
        occurredAtMs: refusedAt,
        failure: hint
          ? `{"error":{"code":"subscription_sharing_usage_limit_exceeded"${hint}}}`
          : "The ChatGPT user has reached their Subscription Sharing usage limit. Ask the user to try again after their usage limit resets or use an API key instead.",
      });
      // An older success reported late never clears the newer refusal.
      await plan.noteOutcome({ occurredAtMs: refusedAt - 1, failure: null });
      expect(
        await plan.availability(Date.parse("2026-10-01T01:30:00.000Z")),
      ).toMatchObject({ state: "paused", until });
      const later = Date.parse("2026-10-01T06:00:00.000Z");
      expect(await plan.availability(later)).toMatchObject(
        until && Date.parse(until) > later
          ? { state: "paused", until }
          : { state: "available", until: null },
      );
    },
  );
});
