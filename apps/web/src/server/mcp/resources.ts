import { runShortcode, imageShortcode } from "@cubby/schemas/identifiers";
import {
  SHORTCODE_PREFIX,
  parseShortcode,
  type ShortcodeType,
} from "@cubby/schemas/values/shortcode";
import {
  ProtocolError,
  ProtocolErrorCode,
  ResourceNotFoundError,
  ResourceTemplate,
  type CompleteResult,
  type McpServer,
  type ServerContext,
} from "@modelcontextprotocol/server";
import { and, asc, eq, ilike, inArray, isNull } from "drizzle-orm";

import { env } from "~/env";
import { getDb } from "~/server/db/helpers/core";
import {
  entityIdentity,
  image as imageTable,
  run as runTable,
} from "~/server/db/schema";
import { entityMcpGetCommandSchema } from "~/server/entity-kernel/contracts";
import { executeEntity } from "~/server/entity-kernel/execute";
import { selectOperationContext } from "~/server/http/request-context";

import { readDirectMemberPrincipal } from "./principal-context";

export const ENTITY_RESOURCE_TEMPLATE_URI = "cubby://entity/{shortcode}";
export const RUN_RESOURCE_TEMPLATE_URI = "cubby://run/{runId}";
export const IMAGE_RESOURCE_TEMPLATE_URI = "cubby://image/{imageId}";

const MAX_COMPLETIONS = 25;

const SHORTCODE_PREFIX_ENTRIES = Object.entries(
  SHORTCODE_PREFIX,
) as ReadonlyArray<readonly [ShortcodeType, string]>;

function singleVariable(value: string | string[] | undefined): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value) && typeof value[0] === "string") return value[0];
  return "";
}

function escapeLikePrefix(raw: string): string {
  return raw
    .replaceAll("\\", "\\\\")
    .replaceAll("%", "\\%")
    .replaceAll("_", "\\_");
}

function matchingKindsForPrefix(prefix: string): ShortcodeType[] {
  const upper = prefix.trim().toUpperCase();
  if (!upper) {
    return ["product", "recipe", "purchase", "expense", "project", "task"];
  }
  const dashIndex = upper.indexOf("-");
  if (dashIndex !== -1) {
    const withDash = upper.slice(0, dashIndex + 1);
    return SHORTCODE_PREFIX_ENTRIES.filter(([, p]) => p === withDash).map(
      ([kind]) => kind,
    );
  }
  return SHORTCODE_PREFIX_ENTRIES.filter(([, p]) => p.startsWith(upper)).map(
    ([kind]) => kind,
  );
}

function requireMemberForResource(extra: ServerContext) {
  const principal = readDirectMemberPrincipal(extra);
  if (!principal) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      "Cubby record resources require an authenticated member session.",
    );
  }
  return principal;
}

/**
 * Register dynamic `cubby://` `ResourceTemplate`s and a context-aware
 * `completion/complete` handler on the `full` MCP surface.
 *
 * Every template passes `list: undefined` so `listMcpResourceCatalog()` stays
 * DB-less and fast. `completion/complete` is installed directly on
 * `server.server` so it receives `ServerContext` (the SDK's default
 * `McpServer.handleResourceCompletion` omits `ServerContext`).
 */
export function registerCubbyResourceTemplates(server: McpServer): void {
  server.registerResource(
    "cubby_entity",
    new ResourceTemplate(ENTITY_RESOURCE_TEMPLATE_URI, { list: undefined }),
    {
      title: "Cubby Entity Record",
      description:
        "Read any Cubby record by its public shortcode (e.g. PRD-4K7M, RCP-4K7M, PUR-4K7M).",
      mimeType: "application/json",
    },
    async (uri, variables, extra) => {
      const principal = requireMemberForResource(extra);
      const shortcode = singleVariable(variables.shortcode)
        .trim()
        .toUpperCase();
      const parsed = parseShortcode(shortcode);
      if (!parsed) {
        throw new ResourceNotFoundError(uri.href);
      }
      const command = entityMcpGetCommandSchema.safeParse({
        action: "get",
        entity: parsed.type,
        id: shortcode,
        missing: "null",
      });
      if (!command.success) {
        throw new ResourceNotFoundError(uri.href);
      }
      const context = await selectOperationContext(principal.context, "strong");
      const result = await executeEntity(context, command.data);
      if (
        !result ||
        typeof result !== "object" ||
        !("item" in result) ||
        !result.item
      ) {
        throw new ResourceNotFoundError(uri.href);
      }
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify(result.item),
          },
        ],
      };
    },
  );

  server.registerResource(
    "cubby_run",
    new ResourceTemplate(RUN_RESOURCE_TEMPLATE_URI, { list: undefined }),
    {
      title: "Cubby Run Summary",
      description:
        "Read the sanitized status and counters of a Cubby Run by RUN- shortcode.",
      mimeType: "application/json",
    },
    async (uri, variables, extra) => {
      const principal = requireMemberForResource(extra);
      const code = singleVariable(variables.runId).trim().toUpperCase();
      const parsed = runShortcode.safeParse(code);
      if (!parsed.success) {
        throw new ResourceNotFoundError(uri.href);
      }
      const db = getDb(principal.context.db);
      const [row] = await db
        .select({
          shortcode: runTable.shortcode,
          purpose: runTable.purpose,
          status: runTable.status,
          trigger: runTable.trigger,
          startedAt: runTable.startedAt,
          endedAt: runTable.endedAt,
          updatedAt: runTable.updatedAt,
          failureCode: runTable.failureCode,
          ordersSeen: runTable.ordersSeen,
          imported: runTable.imported,
          updated: runTable.updated,
          skipped: runTable.skipped,
          notes: runTable.notes,
        })
        .from(runTable)
        .where(
          and(
            eq(runTable.shortcode, parsed.data),
            eq(runTable.actorUserId, principal.context.actorContext.userId),
            isNull(runTable.deletedAt),
          ),
        )
        .limit(1);
      if (!row) {
        throw new ResourceNotFoundError(uri.href);
      }
      const payload = {
        id: row.shortcode,
        purpose: row.purpose,
        status: row.status,
        trigger: row.trigger,
        startedAt: row.startedAt.toISOString(),
        endedAt: row.endedAt?.toISOString() ?? null,
        updatedAt: row.updatedAt.toISOString(),
        failureCode: row.failureCode,
        ordersSeen: row.ordersSeen,
        imported: row.imported,
        updated: row.updated,
        skipped: row.skipped,
        notes: row.notes,
      };
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify(payload),
          },
        ],
      };
    },
  );

  server.registerResource(
    "cubby_image",
    new ResourceTemplate(IMAGE_RESOURCE_TEMPLATE_URI, { list: undefined }),
    {
      title: "Cubby Image Metadata",
      description:
        "Read stored metadata and public R2 URL for a Cubby Image by IMG- shortcode.",
      mimeType: "application/json",
    },
    async (uri, variables, extra) => {
      const principal = requireMemberForResource(extra);
      const code = singleVariable(variables.imageId).trim().toUpperCase();
      const parsed = imageShortcode.safeParse(code);
      if (!parsed.success) {
        throw new ResourceNotFoundError(uri.href);
      }
      const db = getDb(principal.context.db);
      const [row] = await db
        .select({
          shortcode: imageTable.shortcode,
          filename: imageTable.filename,
          key: imageTable.key,
          size: imageTable.size,
          contentType: imageTable.contentType,
          status: imageTable.status,
          width: imageTable.width,
          height: imageTable.height,
          source: imageTable.source,
          createdAt: imageTable.createdAt,
          updatedAt: imageTable.updatedAt,
        })
        .from(imageTable)
        .where(
          and(
            eq(imageTable.shortcode, parsed.data),
            isNull(imageTable.deletedAt),
          ),
        )
        .limit(1);
      if (!row) {
        throw new ResourceNotFoundError(uri.href);
      }
      const r2Origin = env.R2_PUBLIC_URL.replace(/\/+$/u, "");
      const payload = {
        id: row.shortcode,
        filename: row.filename,
        contentType: row.contentType,
        size: row.size,
        width: row.width,
        height: row.height,
        status: row.status,
        source: row.source,
        url: `${r2Origin}/${row.key.replace(/^\/+/u, "")}`,
        createdAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt.toISOString(),
      };
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify(payload),
          },
        ],
      };
    },
  );

  // Install completion/complete directly on the underlying Protocol server so
  // the callback receives ServerContext (the authenticated member principal).
  server.server.registerCapabilities({ completions: {} });
  server.server.setRequestHandler(
    "completion/complete",
    async (request, ctx): Promise<CompleteResult> => {
      const principal = readDirectMemberPrincipal(ctx);
      if (!principal) {
        return { completion: { values: [], hasMore: false } };
      }
      const { ref, argument } = request.params;
      if (ref.type !== "ref/resource") {
        return { completion: { values: [], hasMore: false } };
      }
      const db = getDb(principal.context.db);
      const prefix = argument.value.trim().toUpperCase();
      const pattern = `${escapeLikePrefix(prefix)}%`;

      if (
        ref.uri === ENTITY_RESOURCE_TEMPLATE_URI &&
        argument.name === "shortcode"
      ) {
        const kinds = matchingKindsForPrefix(prefix);
        if (kinds.length === 0) {
          return { completion: { values: [], hasMore: false } };
        }
        const nonRunKinds = kinds.filter((kind) => kind !== "run");
        const includeRuns = kinds.includes("run");
        const [entityRows, runRows] = await Promise.all([
          nonRunKinds.length > 0
            ? db
                .select({ shortcode: entityIdentity.shortcode })
                .from(entityIdentity)
                .where(
                  and(
                    inArray(entityIdentity.kind, nonRunKinds),
                    isNull(entityIdentity.deletedAt),
                    ...(prefix
                      ? [ilike(entityIdentity.shortcode, pattern)]
                      : []),
                  ),
                )
                .orderBy(asc(entityIdentity.shortcode))
                .limit(MAX_COMPLETIONS + 1)
            : Promise.resolve([]),
          includeRuns
            ? db
                .select({ shortcode: runTable.shortcode })
                .from(runTable)
                .where(
                  and(
                    eq(
                      runTable.actorUserId,
                      principal.context.actorContext.userId,
                    ),
                    isNull(runTable.deletedAt),
                    ...(prefix ? [ilike(runTable.shortcode, pattern)] : []),
                  ),
                )
                .orderBy(asc(runTable.shortcode))
                .limit(MAX_COMPLETIONS + 1)
            : Promise.resolve([]),
        ]);
        const values = [
          ...entityRows
            .map((row) => row.shortcode)
            .filter((code): code is string => typeof code === "string"),
          ...runRows.map((row) => row.shortcode),
        ].toSorted();
        const hasMore = values.length > MAX_COMPLETIONS;
        return {
          completion: {
            values: hasMore ? values.slice(0, MAX_COMPLETIONS) : values,
            hasMore,
          },
        };
      }

      if (ref.uri === RUN_RESOURCE_TEMPLATE_URI && argument.name === "runId") {
        const rows = await db
          .select({ shortcode: runTable.shortcode })
          .from(runTable)
          .where(
            and(
              eq(runTable.actorUserId, principal.context.actorContext.userId),
              isNull(runTable.deletedAt),
              ...(prefix ? [ilike(runTable.shortcode, pattern)] : []),
            ),
          )
          .orderBy(asc(runTable.shortcode))
          .limit(MAX_COMPLETIONS + 1);
        const values = rows.map((row) => row.shortcode);
        const hasMore = values.length > MAX_COMPLETIONS;
        return {
          completion: {
            values: hasMore ? values.slice(0, MAX_COMPLETIONS) : values,
            hasMore,
          },
        };
      }

      if (
        ref.uri === IMAGE_RESOURCE_TEMPLATE_URI &&
        argument.name === "imageId"
      ) {
        const rows = await db
          .select({ shortcode: entityIdentity.shortcode })
          .from(entityIdentity)
          .where(
            and(
              eq(entityIdentity.kind, "image"),
              isNull(entityIdentity.deletedAt),
              ...(prefix ? [ilike(entityIdentity.shortcode, pattern)] : []),
            ),
          )
          .orderBy(asc(entityIdentity.shortcode))
          .limit(MAX_COMPLETIONS + 1);
        const values = rows
          .map((row) => row.shortcode)
          .filter((code): code is string => typeof code === "string");
        const hasMore = values.length > MAX_COMPLETIONS;
        return {
          completion: {
            values: hasMore ? values.slice(0, MAX_COMPLETIONS) : values,
            hasMore,
          },
        };
      }

      return { completion: { values: [], hasMore: false } };
    },
  );
}
