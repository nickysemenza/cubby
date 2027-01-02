import { describe, expect, it } from "vite-plus/test";

import { importRunMember } from "./import-run-member";

describe("importRunMember", () => {
  it("refuses cross-site POST with Cookie and Sec-Fetch-Site: cross-site with 403", async () => {
    const request = new Request(
      "https://cubby.example/api/import/runs/RUN-SYN001/browser-decision",
      {
        method: "POST",
        headers: {
          cookie: "better-auth.session_token=synthetic-session-token",
          "sec-fetch-site": "cross-site",
          origin: "https://evil.example",
        },
      },
    );

    const result = await importRunMember(request);
    expect(result).toBeInstanceOf(Response);
    const response = result as Response;
    expect(response.status).toBe(403);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
  });

  it("refuses unauthenticated POST with 401", async () => {
    const request = new Request(
      "https://cubby.example/api/import/runs/RUN-SYN001/browser-decision",
      {
        method: "POST",
        headers: {
          "sec-fetch-site": "same-origin",
          origin: "https://cubby.example",
        },
      },
    );

    const result = await importRunMember(request);
    expect(result).toBeInstanceOf(Response);
    const response = result as Response;
    expect(response.status).toBe(401);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
  });
});
