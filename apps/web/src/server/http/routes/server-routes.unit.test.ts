import { readFileSync } from "node:fs";

import { describe, expect, it } from "vite-plus/test";

import { serverRouteRelativePath } from "~/lib/http/route-handler";
import {
  lazyServerRoute,
  SERVER_ROUTE_ID,
} from "~/lib/http/server-route-loader";

type FileRouteModule = {
  readonly Route: {
    readonly options?: {
      readonly server?: {
        readonly handlers?: Record<PropertyKey, unknown>;
      };
    };
  };
};

// Load only the lightweight server-only route stubs (never UI routes via routeTree.gen.ts).
const apiAndWellKnownRouteModules = import.meta.glob<FileRouteModule>(
  ["../../../routes/api/**/*.ts", "../../../routes/\\[.\\]well-known*.ts"],
  { eager: true },
);

// Mirror the server-route glob without adding test hooks to the runtime loader.
const serverHandlerModules = import.meta.glob([
  "./**/*.ts",
  "!./**/*.test.ts",
  "!./**/*.impl.ts",
  "!./**/*.gen.ts",
  "!./route-types.ts",
]);

describe("lazy server HTTP routes", () => {
  it("maps every API and well-known route stub 1-to-1 to a server handler module with no orphans", () => {
    const entries = Object.entries(apiAndWellKnownRouteModules).sort(
      ([a], [b]) => a.localeCompare(b),
    );
    expect(entries.length).toBeGreaterThan(0);

    const expectedModules: string[] = [];
    for (const [relativeFile, module] of entries) {
      const source = readFileSync(
        new URL(relativeFile, import.meta.url),
        "utf8",
      );
      const match = /createFileRoute\(\s*"([^"]+)"\s*,?\s*\)/u.exec(source);
      expect(match?.[1], `createFileRoute ID in ${relativeFile}`).toBeTruthy();
      expect(
        module.Route.options?.server?.handlers?.[SERVER_ROUTE_ID],
        `server.handlers in ${relativeFile}`,
      ).toBe(match![1]);
      expectedModules.push(`./${serverRouteRelativePath(match![1]!)}.ts`);
    }

    expect(Object.keys(serverHandlerModules).sort()).toEqual(
      expectedModules.sort(),
    );
  });

  it("maps index routes to index modules", () => {
    expect(serverRouteRelativePath("/api/example/")).toBe("api/example/index");
  });

  it("throws immediately when binding an unknown route ID", () => {
    expect(() => lazyServerRoute("/api/does-not-exist", ["GET"])).toThrow(
      /Missing server HTTP route handler module/,
    );
  });

  it("lazily dispatches real server handlers and preserves method enforcement", async () => {
    const aasa = lazyServerRoute("/.well-known/apple-app-site-association", [
      "GET",
    ]);
    const aasaResponse = await aasa.GET({
      request: new Request(
        "https://cubby.example/.well-known/apple-app-site-association",
      ),
    });
    expect(aasaResponse.status).toBe(200);
    expect(aasaResponse.headers.get("content-type")).toContain(
      "application/json",
    );

    const operations = lazyServerRoute("/api/operations/$operations", ["ANY"]);
    const refusal = await operations.ANY({
      request: new Request(
        "https://cubby.example/api/operations/entity.detail",
        {
          method: "GET",
        },
      ),
    });
    expect(refusal.status).toBe(405);
    expect(refusal.headers.get("allow")).toBe("POST");
  });

  it("fails clearly if a route declares an HTTP method the server module does not export", async () => {
    const bad = lazyServerRoute("/.well-known/apple-app-site-association", [
      "DELETE",
    ]);
    await expect(
      bad.DELETE({
        request: new Request(
          "https://cubby.example/.well-known/apple-app-site-association",
          { method: "DELETE" },
        ),
      }),
    ).rejects.toThrow(/does not export handler for DELETE/);
  });
});
