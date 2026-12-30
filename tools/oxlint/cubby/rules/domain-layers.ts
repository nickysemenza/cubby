import { readFileSync } from "node:fs";
import { dirname, posix, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineRule, type ESTree } from "vite-plus/lint/plugins";

/**
 * Layer direction for the domain-first layout (docs/adr/0019-domain-first-server-layout.md).
 *
 * Server: a role is the path segment after `domains/<x>/server/` or `generic/<x>/`
 * (`repo`, `service`, `operations`, as a folder or a `<role>.ts` file). The
 * entry points `http/`, `mcp/`, `worker/`, `workflows/` and the kernel's module
 * list (`kernel/modules.ts`) import like `operations` but are imported as
 * platform infrastructure. Roles
 * import only the same or a lower role (`operations` → `service` → `repo` →
 * `db`), in any domain; `ai/repo/` and `ai/<x>/repo/` rank as `repo`. `repo`
 * never imports `ai/` except those and `ai/policy/`, and never value-imports
 * `http/`: a repo that runs kernel commands takes a db-bound services factory
 * from its caller. `ai/policy/` imports only itself and packages, types
 * included, so a repo never reaches model code. A `service`
 * value-imports nothing from `db/` but `db/freshness/` and never imports a
 * schema or `db/helpers`; other platform code and `generic/*` never import a
 * domain's `service` or `operations`.
 *
 * Server core (`entity-kernel/`, `generic/`, `mcp/`) imports no domain server
 * code, types included; domain hooks invert through typed entity plugins.
 *
 * Client: `ui/` imports none of `domains/<x>/ui/`, `entity/` or `integrations/`; `entity/` does not
 * import `domains/<x>/ui/`.
 *
 * Web source never re-exports from an `index.ts` barrel: importers name the
 * owning module.
 *
 * Tests, fixtures, and live evals are exempt.
 */

const repoRoot = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../../..",
);
const WEB_EXACT_IMPORTS = ((): ReadonlyMap<string, string> => {
  const pkg = JSON.parse(
    readFileSync(resolve(repoRoot, "apps/web/package.json"), "utf8"),
  ) as {
    imports?: Record<string, string | { default?: string }>;
  };
  const map = new Map<string, string>();
  for (const [specifier, target] of Object.entries(pkg.imports ?? {})) {
    if (specifier.includes("*")) continue;
    const resolved = typeof target === "string" ? target : target.default;
    if (typeof resolved === "string") {
      map.set(specifier, posix.join("apps/web", resolved));
    }
  }
  return map;
})();
const SRC = "apps/web/src/";
const SERVER = `${SRC}server/`;
const RANK = { repo: 1, service: 2, operations: 3 } as const;
type Role = keyof typeof RANK;
const DOMAIN_SERVER = /^apps\/web\/src\/domains\/[^/]+\/server\//u;
const FEATURE =
  /^apps\/web\/src\/domains\/(?:[^/]+\/ui\/|(?:registry|plugin-helpers|plugin-loader)(?:[.]|$))/u;
const ROLE_PATH =
  /^apps\/web\/src\/(?:server\/(generic)\/[^/]+|domains\/[^/]+\/server)\/(repo|service|operations)(?:[./]|$)/u;
const EXEMPT = /\.(?:test|spec)\.tsx?$|\.fixtures\.tsx?$|\.live-eval\.ts$/u;

const ENTRY_PATH =
  /^apps\/web\/src\/server\/(?:(?:http|mcp|worker|workflows)(?:[./]|$)|kernel\/modules(?:\.ts)?$)/u;

const SERVER_CORE = /^apps\/web\/src\/server\/(?:entity-kernel|generic|mcp)\//u;
/** Plugin registries that dispatch lazily into domains, then a shrink-only baseline of leaks. */
const CORE_EXEMPT = new Set([
  "apps/web/src/server/entity-kernel/plugins.ts",
  "apps/web/src/server/entity-kernel/scaffolds.ts",
  "apps/web/src/server/generic/data-quality/repo/sql.ts",
  "apps/web/src/server/generic/data-quality/repo/stored-sql.ts",
  "apps/web/src/server/generic/data-quality/repo/stored.ts",
  "apps/web/src/server/generic/relatedness/repo/relationship-query.ts",
  "apps/web/src/server/generic/relatedness/repo/traversal.ts",
  "apps/web/src/server/mcp/purchase-agent-protocol.ts",
]);
const BARREL = /^apps\/web\/src\/(?:.+\/)?index\.tsx?$/u;

const isRole = (value: string | undefined): value is Role =>
  value === "repo" || value === "service" || value === "operations";

const AI_REPO_PATH = /^apps\/web\/src\/server\/ai\/(?:[^/]+\/)?repo(?:[./]|$)/u;
const HTTP_PATH = /^apps\/web\/src\/server\/http(?:[./]|$)/u;
const AI_POLICY_PATH = /^apps\/web\/src\/server\/ai\/policy(?:[./]|$)/u;

function roleOf(path: string): { area: string; role: Role } | undefined {
  if (AI_REPO_PATH.test(path)) return { area: "ai", role: "repo" };
  const match = ROLE_PATH.exec(path);
  const role = match?.[2];
  if (!match || !isRole(role)) return;
  return { area: match[1] ?? "domains", role };
}

const isDb = (path: string) =>
  /^apps\/web\/src\/server\/db(?:[./]|$)/u.test(path);
const isDbInternals = (path: string) =>
  /^apps\/web\/src\/server\/db\/(?:schema|helpers|database-runtime|repository-access|[^/]*tables|[^/]*schema[^/]*$)(?:[./]|$)/u.test(
    path,
  ) ||
  /^apps\/web\/src\/server\/generated\/(?:declared-edges|entity-edges|entity-table-definitions|entity-tables|identity-storage-tables)\.gen(?:[./]|$)/u.test(
    path,
  );
const isDbFreshness = (path: string) =>
  /^apps\/web\/src\/server\/db\/freshness(?:[./]|$)/u.test(path);
const isAi = (path: string) =>
  /^apps\/web\/src\/server\/ai(?:[./]|$)/u.test(path) &&
  !AI_REPO_PATH.test(path) &&
  !AI_POLICY_PATH.test(path);
const isDomainUpper = (path: string) => {
  const role = roleOf(path);
  return role?.area === "domains" && role.role !== "repo";
};

/** The repo-relative path a static specifier names, or undefined for packages. */
export function targetPath(
  filename: string,
  source: string,
): string | undefined {
  if (
    source === "@cubby/recipebridge/media" ||
    source === "@cubby/recipebridge/html"
  )
    return `${SERVER}wasm`;
  if (source.startsWith("~/")) return posix.join(SRC, source.slice(2));
  const exactImport = WEB_EXACT_IMPORTS.get(source);
  if (exactImport) return exactImport;
  if (source.startsWith("#web/"))
    return posix.join("apps/web", source.slice(5));
  if (source.startsWith("./") || source.startsWith("../"))
    return posix.normalize(posix.join(posix.dirname(filename), source));
}

type LayerMessage =
  | "upward"
  | "repoAi"
  | "repoHttp"
  | "policyImpure"
  | "serviceDb"
  | "platformUpward"
  | "serverRoute"
  | "serverCoreDomain"
  | "uiUpward"
  | "entityUpward"
  | "domainServer"
  | "workerWasm";

export function violation(
  from: string,
  to: string,
  typeOnly: boolean,
): LayerMessage | undefined {
  const coreDomain =
    SERVER_CORE.test(from) && !CORE_EXEMPT.has(from) && DOMAIN_SERVER.test(to)
      ? "serverCoreDomain"
      : undefined;
  // Entry points compose services like operations, but stay importable
  // platform infrastructure (`workflows/runs/execution`, `http/request-context`).
  const fromRole: ReturnType<typeof roleOf> = ENTRY_PATH.test(from)
    ? { area: "entry", role: "operations" }
    : roleOf(from);
  const toRole = roleOf(to);
  if (from.startsWith(SERVER) || DOMAIN_SERVER.test(from)) {
    if (
      !typeOnly &&
      (to.startsWith(`${SRC}routes/`) ||
        to.endsWith(".tsx") ||
        FEATURE.test(to))
    )
      return "serverRoute";
    if (fromRole?.role === "service" && isDbInternals(to)) return "serviceDb";
    if (AI_POLICY_PATH.test(from) && !AI_POLICY_PATH.test(to))
      return "policyImpure";
    if (typeOnly) return coreDomain;
    if (fromRole?.role === "service" && isDb(to) && !isDbFreshness(to))
      return "serviceDb";
    if (fromRole?.role === "repo" && isAi(to)) return "repoAi";
    if (fromRole?.role === "repo" && HTTP_PATH.test(to)) return "repoHttp";
    if (fromRole && toRole && RANK[toRole.role] > RANK[fromRole.role])
      return "upward";
    if (!fromRole && isDomainUpper(to)) return "platformUpward";
    if (fromRole?.area === "generic" && isDomainUpper(to))
      return "platformUpward";
    if (isDb(from) && toRole) return "upward";
    return coreDomain;
  }
  if (
    /^apps\/web\/src\/server\/wasm(?:-(?:media|html|telemetry))?(?:\.ts)?$/u.test(
      to,
    )
  )
    return "workerWasm";
  if (typeOnly) return;
  if (DOMAIN_SERVER.test(to)) return "domainServer";
  if (
    from.startsWith(`${SRC}ui/`) &&
    (FEATURE.test(to) || /^apps\/web\/src\/(?:entity|integrations)\//u.test(to))
  )
    return "uiUpward";
  if (from.startsWith(`${SRC}entity/`) && FEATURE.test(to))
    return "entityUpward";
}

export const domainLayersRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Keep imports flowing operations → service → repo → db, and ui → entity → features never upward.",
    },
    messages: {
      operationDeclaration:
        "Declare operations in a contract module, outside UI components.",
      upward:
        'A {{from}} module may not import "{{source}}" ({{to}}): roles import only the same or a lower layer (operations → service → repo → db).',
      repoAi:
        'A repo module may not import "{{source}}": model calls belong in a service.',
      repoHttp:
        'A repo module may not import "{{source}}": the request layer composes repos. Take a db-bound services factory (`KernelServicesFor`) from the caller instead.',
      policyImpure:
        'ai/policy/ may not import "{{source}}": AI policy declarations import only ai/policy/ and packages, types included, so repos can read them without model code.',
      serviceDb:
        'A service may not import "{{source}}": reach the database through a repo function.',
      platformUpward:
        'Platform and generic code may not import a domain\'s service or operations ("{{source}}"); depend on its repo or invert the call.',
      routePage:
        "Only route files may import #web/route-page components. Import the implementation directly elsewhere.",
      serverRoute:
        'Server code may not import browser route or TSX module "{{source}}".',
      serverCoreDomain:
        'Server core (entity-kernel/, generic/, mcp/) may not import domain module "{{source}}". Invert this dependency through an entity plugin or domain adapter.',
      barrel:
        "Do not re-export from an index barrel; import the owning module directly.",
      uiUpward:
        'ui/ may not import "{{source}}": shared UI stays independent of entity, feature and query code.',
      entityUpward:
        'entity/ may not import "{{source}}": the entity platform stays independent of feature folders.',
      domainServer:
        'Only server modules may import domain server code ("{{source}}").',
      workerWasm:
        'Worker WASM capabilities ("{{source}}") belong in src/server; use ~/lib/wasm for browser-safe compute.',
    },
  },
  create(context) {
    const filename = relative(repoRoot, context.filename).split("\\").join("/");
    if (!filename.startsWith(SRC) || EXEMPT.test(filename)) return {};
    const barrel = BARREL.test(filename);
    const check = (
      node: ESTree.Node,
      sourceNode: ESTree.Node | null | undefined,
      typeOnly: boolean,
    ) => {
      if (
        sourceNode?.type !== "Literal" ||
        typeof sourceNode.value !== "string"
      )
        return;
      const source = sourceNode.value;
      if (
        (source.startsWith("#web/route-page/") ||
          source.startsWith("#web/generated-route-page/") ||
          source === "#web/route-registry") &&
        !filename.startsWith(`${SRC}routes/`)
      ) {
        context.report({ node, messageId: "routePage" });
        return;
      }
      if (
        source === "#web/route-chrome" &&
        !filename.startsWith(`${SRC}routes/`) &&
        filename !== `${SRC}router.tsx`
      ) {
        context.report({ node, messageId: "routePage" });
        return;
      }
      const to = targetPath(filename, source);
      if (!to) return;
      const messageId = violation(filename, to, typeOnly);
      if (!messageId) return;
      context.report({
        node,
        messageId,
        data: {
          source,
          from: ENTRY_PATH.test(filename)
            ? "operations"
            : (roleOf(filename)?.role ?? "platform"),
          to: roleOf(to)?.role ?? (isDb(to) ? "db" : "platform"),
        },
      });
    };
    return {
      CallExpression(node) {
        if (!filename.endsWith(".tsx")) return;
        const callee = node.callee;
        const key =
          callee.type === "MemberExpression" ? callee.property : callee;
        const name =
          key.type === "Identifier"
            ? key.name
            : key.type === "Literal"
              ? key.value
              : undefined;
        if (name === "defineContract" || name === "defineOperationDomain")
          context.report({ node, messageId: "operationDeclaration" });
      },
      ImportDeclaration(node) {
        const typeOnly =
          node.importKind === "type" ||
          (node.specifiers.length > 0 &&
            node.specifiers.every(
              (s) => s.type === "ImportSpecifier" && s.importKind === "type",
            ));
        check(node, node.source, typeOnly);
      },
      ExportNamedDeclaration(node) {
        if (!node.source) return;
        if (barrel) context.report({ node, messageId: "barrel" });
        const typeOnly =
          node.exportKind === "type" ||
          (node.specifiers.length > 0 &&
            node.specifiers.every(
              (specifier) => specifier.exportKind === "type",
            ));
        check(node, node.source, typeOnly);
      },
      ExportAllDeclaration(node) {
        if (barrel) context.report({ node, messageId: "barrel" });
        check(node, node.source, node.exportKind === "type");
      },
      ImportExpression(node) {
        check(node, node.source, false);
      },
    };
  },
});
