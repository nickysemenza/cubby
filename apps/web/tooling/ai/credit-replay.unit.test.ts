import { afterEach, expect, it, vi } from "vite-plus/test";
import { sendCreditReplay } from "./credit-replay";
afterEach(() => {
  vi.unstubAllEnvs();
});
it.each([
  ["anthropic", "subscriber_credit"],
  ["google-ai-studio", "google_credit"],
])(
  "only sends opted-in %s requests against included credits",
  async (route, funding) => {
    vi.stubEnv("CI", undefined);
    vi.stubEnv("CUBBY_BROWSER_REPLAY_CREDIT", undefined);
    const request = new Request("https://gateway.example/" + route + "/test", {
      method: "POST",
      headers: {
        "x-cubby-inference-funding": funding,
        "cf-aig-byok-alias": "subscriber-credit",
        "cf-aig-no-wholesale": "true",
      },
    });
    const turns: { status: number; funding: string }[] = [];
    const forward = vi.fn(async () => new Response(null, { status: 429 }));
    const send = () => sendCreditReplay(request, route, turns, 1, forward);
    await expect(send()).rejects.toThrow(/included credit/);
    vi.stubEnv("CUBBY_BROWSER_REPLAY_CREDIT", "1");
    await expect(
      sendCreditReplay(request, "openai", turns, 1, forward),
    ).rejects.toThrow(/included credit/);
    for (const [name, value] of [
      ["x-cubby-inference-funding", "paid"],
      ["cf-aig-byok-alias", "paid"],
      ["cf-aig-no-wholesale", "false"],
    ] as const) {
      const altered = request.clone();
      altered.headers.set(name, value);
      await expect(
        sendCreditReplay(altered, route, turns, 1, forward),
      ).rejects.toThrow(/included credit/);
    }
    expect(forward).not.toHaveBeenCalled();
    await send();
    expect(request.headers.get("cf-aig-collect-log-payload")).toBe("false");
    expect(turns).toEqual([{ status: 429, funding }]);
    await expect(send()).rejects.toThrow(/included credit/);
    expect(forward).toHaveBeenCalledTimes(1);
  },
);
