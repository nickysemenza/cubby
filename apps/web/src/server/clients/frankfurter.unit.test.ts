import { describe, expect, it, vi } from "vite-plus/test";

import { fetchFrankfurterRate } from "./frankfurter";

describe("fetchFrankfurterRate", () => {
  it("refuses a rate quoted against a different base currency", async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({
        base: "GBP",
        date: "2026-01-02",
        rates: { USD: 1.25 },
      }),
    );
    await expect(
      fetchFrankfurterRate({ baseCurrency: "EUR" }, { fetchFn }),
    ).resolves.toBeNull();
  });

  it("fetches historical rate for a past date", async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          base: "EUR",
          date: "2026-05-26",
          rates: { USD: 1.1582 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );

    const result = await fetchFrankfurterRate(
      { baseCurrency: "eur", quoteCurrency: "USD", date: "2026-05-26" },
      { today: "2026-12-06", fetchFn },
    );

    expect(fetchFn).toHaveBeenCalledWith(
      "https://api.frankfurter.dev/v1/2026-05-26?base=EUR&symbols=USD",
      expect.objectContaining({ method: "GET" }),
    );
    expect(result).toEqual({
      rateDate: "2026-05-26",
      baseCurrency: "EUR",
      quoteCurrency: "USD",
      rate: 1.1582,
      source: "frankfurter_ecb",
    });
  });

  it("uses /latest for future planned dates", async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          base: "EUR",
          date: "2026-12-04",
          rates: { USD: 1.142 },
        }),
        { status: 200 },
      ),
    );

    const result = await fetchFrankfurterRate(
      { baseCurrency: "EUR", date: "2027-03-05" },
      { today: "2026-12-06", fetchFn },
    );

    expect(fetchFn).toHaveBeenCalledWith(
      "https://api.frankfurter.dev/v1/latest?base=EUR&symbols=USD",
      expect.anything(),
    );
    expect(result?.rateDate).toBe("2026-12-04");
    expect(result?.rate).toBe(1.142);
  });

  it("skips network for unsupported/non-fiat loyalty codes like UGC", async () => {
    const fetchFn = vi.fn<typeof fetch>();

    const result = await fetchFrankfurterRate(
      { baseCurrency: "UGC", date: "2026-05-07" },
      { today: "2026-12-06", fetchFn },
    );

    expect(fetchFn).not.toHaveBeenCalled();
    expect(result).toBeNull();
  });

  it("returns null gracefully on network errors or a non-OK HTTP response", async () => {
    const failingFetch = vi
      .fn<typeof fetch>()
      .mockRejectedValue(new Error("offline"));

    expect(
      await fetchFrankfurterRate(
        { baseCurrency: "JPY", date: "2025-04-07" },
        { today: "2026-12-06", fetchFn: failingFetch },
      ),
    ).toBeNull();

    const errorFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response("error", { status: 503 }));

    expect(
      await fetchFrankfurterRate(
        { baseCurrency: "JPY", date: "2025-04-07" },
        { today: "2026-12-06", fetchFn: errorFetch },
      ),
    ).toBeNull();
  });
});
