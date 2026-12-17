import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineRule, type ESTree } from "vite-plus/lint/plugins";

const repoRoot = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../../..",
);

const SANCTIONED_PREFIXES = ["apps/web/src/server/http/routes/"] as const;

const SANCTIONED_FILES = new Set<string>([
  // Cloudflare Worker entry points
  "apps/web/src/server/worker/http.ts",
  "apps/web/src/server/worker/queue.ts",
  "apps/web/src/server/worker/scheduled.ts",

  // Durable Object shells exported from cf-server.ts
  "apps/web/src/domains/calendar/server/operations/durable-object.ts",
  "apps/web/src/domains/purchase-import/server/operations/agent-host.ts",
  "apps/web/src/domains/shop/server/operations/account-actor.ts",

  // Composition dispatch, optional runtime tracing, and dynamic per-entity loaders
  "apps/web/src/server/workflows/runs/run-purposes.ts",
  "apps/web/src/server/observability/tracing.ts",
  "apps/web/src/server/entity-kernel/plugins.ts",
  "apps/web/src/server/entity-kernel/metadata/canonical-edit-validator.server.ts",
  "apps/web/src/domains/plugin-loader.ts",
  // Background job dispatch loads each job's module on its first dispatch so
  // an isolate initializes only the jobs it runs (#5075).
  "apps/web/src/server/workflows/background-tasks/dispatch-v4.ts",
]);

const SANCTIONED_TARGETS: Record<string, ReadonlySet<string>> = {
  // The sandbox imports Cloudflare RpcTarget, unavailable in Node operations.
  "apps/web/src/domains/member-pi/server/service/model.ts": new Set([
    "~/server/mcp/dynamic-worker-sandbox",
  ]),
  "apps/web/src/server/db/repository-access.boundary.ts": new Set([
    "~/server/db",
  ]),
  "apps/web/src/server/http/authenticate.ts": new Set([
    "~/server/mcp/auth",
    "~/domains/run/server/repo/agent-auth",
    "~/domains/run/server/repo/run-control",
  ]),
  "apps/web/src/server/http/request-context.ts": new Set([
    "./request-services",
    "~/server/clients/usda",
    "~/domains/usda-release/server/service/client",
  ]),
  "apps/web/src/server/mcp/http-handler.ts": new Set([
    "~/server/mcp/tool-bindings",
    "~/server/mcp/server",
    "~/server/observability/analytics-engine",
    "~/server/mcp/auth",
    "~/server/http/authenticate",
    "~/server/generated/mcp-tool-data.gen",
  ]),
  // Lazy MCP tool sources and the coordinator's MCP ingress: tools compile on
  // first use, and a Run's coordinator loads MCP only when a tool runs (#5075).
  "apps/web/src/server/mcp/tool-binding.ts": new Set([
    "~/contracts/mcp-tools",
    "~/server/mcp/kernel-actions",
  ]),
  "apps/web/src/server/mcp/server.ts": new Set([
    "~/server/entity-kernel/contracts",
  ]),
  "apps/web/src/domains/purchase-import/server/operations/browser-repair-loader.ts":
    new Set(["~/domains/retailer-capture/server/operations/browser-repair"]),
  "apps/web/src/domains/purchase-import/server/operations/agent-services.ts":
    new Set([
      "~/server/mcp/auth",
      "~/server/mcp/http-handler",
      "~/server/http/authenticate",
      "~/server/http/request-context",
      "~/domains/photo-import/server/repo/run/photo-run",
      "./mail-import-claim",
      "./run-review",
    ]),
  "apps/web/src/server/workflows/runs/hosted-coordinator.ts": new Set([
    "~/domains/purchase-agent/server/service/dispatch",
    "~/domains/purchase-import/server/operations/agent-services",
  ]),
  "apps/web/src/server/mcp/mcp.server.ts": new Set(["~/server/mcp/server"]),
  "apps/web/src/server/mcp/purchase-agent-protocol.ts": new Set([
    "~/domains/purchase-import/server/operations/mail-tool",
  ]),
  "apps/web/src/server/entity-kernel/scaffold-loader.ts": new Set([
    "./scaffolds",
  ]),
  "apps/web/src/server/entity-kernel/repo/repository.ts": new Set([
    "~/server/generic/removal/repo/dispositions",
    "~/domains/image/server/repo/entity-image-sync",
  ]),
  "apps/web/src/server/operation-runtime/operation.server.ts": new Set([
    "~/domains/run/server/repo/session-operation",
  ]),
  "apps/web/src/domains/product/server/service/upc-lookup.ts": new Set([
    "~/server/ai/semantic-decisions",
    "~/server/ai/decision-model",
  ]),
  "apps/web/src/domains/financial-transaction/server/repo/purchase-event-records.ts":
    new Set([
      "~/domains/purchase/server/repo/purchase",
      "~/domains/expense/server/repo/crud",
    ]),
};

const SANCTIONED_GLOB_FILES = new Set<string>([
  "apps/web/src/server/entity-kernel/metadata/loaders.ts",
  "apps/web/src/server/operation-runtime/operation-handlers.server.ts",
]);

function isSanctionedFile(relativeFilename: string): boolean {
  if (SANCTIONED_FILES.has(relativeFilename)) return true;
  return SANCTIONED_PREFIXES.some((prefix) =>
    relativeFilename.startsWith(prefix),
  );
}

function staticSourceLiteral(node: ESTree.ImportExpression): string | null {
  return node.source.type === "Literal" && typeof node.source.value === "string"
    ? node.source.value
    : null;
}

function isLazyImportMetaGlob(node: ESTree.CallExpression): boolean {
  if (
    node.callee.type !== "MemberExpression" ||
    node.callee.computed ||
    node.callee.property.type !== "Identifier" ||
    node.callee.property.name !== "glob" ||
    node.callee.object.type !== "MetaProperty" ||
    node.callee.object.meta.name !== "import" ||
    node.callee.object.property.name !== "meta"
  ) {
    return false;
  }
  const options = node.arguments[1];
  if (options?.type === "ObjectExpression") {
    const eagerProp = options.properties.find(
      (prop) =>
        prop.type === "Property" &&
        !prop.computed &&
        prop.key.type === "Identifier" &&
        prop.key.name === "eager" &&
        prop.value.type === "Literal" &&
        prop.value.value === true,
    );
    if (eagerProp) return false;
  }
  return true;
}

export const noArbitraryDynamicImportRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Keep server dynamic imports confined to Worker entries, Durable Object shells, HTTP/MCP seams, and explicit composition roots.",
    },
    messages: {
      disallowed:
        "Use a static import here. Dynamic import() in server code is restricted to Worker entries, Durable Object shells, HTTP/MCP seams, and explicit composition roots (ADR 0019); break cycles by extracting a shared leaf module instead.",
      disallowedTarget:
        "Dynamic import('{{target}}') is not a sanctioned target for this module; use a static import or extract a leaf module.",
      disallowedGlob:
        "Use static imports instead of lazy import.meta.glob() outside the sanctioned operation/metadata loaders (ADR 0019).",
    },
  },
  create(context) {
    const filename = context.filename.replaceAll("\\", "/");
    const relativeFilename = filename.startsWith(`${repoRoot}/`)
      ? filename.slice(repoRoot.length + 1)
      : filename;

    const allowGlob = SANCTIONED_GLOB_FILES.has(relativeFilename);
    const globVisitor = allowGlob
      ? {}
      : {
          CallExpression(node: ESTree.CallExpression) {
            if (isLazyImportMetaGlob(node)) {
              context.report({ node, messageId: "disallowedGlob" });
            }
          },
        };

    if (isSanctionedFile(relativeFilename)) return globVisitor;

    const allowedTargets = SANCTIONED_TARGETS[relativeFilename];
    if (allowedTargets) {
      return {
        ...globVisitor,
        ImportExpression(node) {
          const target = staticSourceLiteral(node);
          if (target !== null && allowedTargets.has(target)) return;
          context.report({
            node,
            messageId: "disallowedTarget",
            data: { target: target ?? "<dynamic>" },
          });
        },
      };
    }

    return {
      ...globVisitor,
      ImportExpression(node) {
        context.report({ node, messageId: "disallowed" });
      },
    };
  },
});
