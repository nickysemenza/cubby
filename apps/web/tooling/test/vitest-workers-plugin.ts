import { join } from "node:path";
import { shopTestUpstream } from "../workerd/shop-test-upstream.ts";

/**
 * The `workers` project's workerd pool. Vite bundles `vitest.config.ts` and
 * hoists every package import it reaches, so the plugin loads through
 * `import()` only when a run defines this project.
 */
export async function workersPlugin() {
  const { cloudflareTest } = await import("@cloudflare/vitest-plugin");
  return cloudflareTest({
    miniflare: {
      outboundService: async (request) => {
        if (
          ["https://accounts.shop.app", "https://mcp.shop.com"].includes(
            new URL(request.url).origin,
          )
        ) {
          return shopTestUpstream(
            request.url,
            await request.text(),
            new Headers([...request.headers]),
          );
        }
        if (
          request.url === "https://auth.openai.com/api/accounts/oauth/token"
        ) {
          return new Response("synthetic token rejection", { status: 400 });
        }
        // Miniflare's Request is not Node's native Request class.
        return fetch(request.url, {
          method: request.method,
          headers: [...request.headers],
          redirect: request.redirect,
          body:
            request.method === "GET" || request.method === "HEAD"
              ? undefined
              : await request.arrayBuffer(),
        });
      },
    },
    config: join(
      import.meta.dirname,
      "../workerd/workers-test.cloudflare.config.ts",
    ),
  });
}
