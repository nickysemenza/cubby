import { fromPartial } from "@total-typescript/shoehorn";
import { expect, it } from "vitest";

import { withCfEnv } from "~/server/cf-env";

import { handlers } from "./well-known.shop-client";

it("publishes the registered client identity without using request host or cookies", async () => {
  const origin = "https://household.example";
  const response = await withCfEnv(
    fromPartial<Env>({ APP_ORIGIN: origin }),
    async () =>
      handlers.GET({
        request: new Request(
          "https://other.example/.well-known/shop-client.json",
        ),
        params: {},
      }),
  );
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toContain("application/json");
  expect(response.headers.get("cache-control")).toContain("public");
  expect(response.headers.get("access-control-allow-origin")).toBe("*");
  expect(await response.json()).toEqual({
    client_id: origin + "/.well-known/shop-client.json",
    client_name: "Cubby",
    client_uri: origin,
    redirect_uris: [origin + "/api/shop/oauth/callback"],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  });
});
