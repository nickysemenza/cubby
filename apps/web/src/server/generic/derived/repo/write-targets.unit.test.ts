import type { Entity } from "@cubby/schemas/entity";
import type { EntityRelationship } from "@cubby/schemas/entity-integrity";
import {
  entityManifest,
  imageDisplayBindings,
} from "@cubby/schemas/entity-manifest";
import { CUTOUT_ELIGIBLE_ENTITY_KINDS } from "@cubby/schemas/image-summary";
import { searchableEntities } from "@cubby/schemas/search";
import { fromPartial } from "@total-typescript/shoehorn";
import { is } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";
import type pg from "pg";
import { describe, expect, it } from "vite-plus/test";

import { createDatabase } from "~/server/db/database-runtime";
import { previousKey } from "~/server/db/derived-capture";
import {
  entityStoredDerivedDeclarations,
  storedDerived,
  type EntityStoredDerivedDeclaration,
} from "~/server/db/derived-declarations";
import * as schema from "~/server/db/schema";
import { rebuildDeclarations } from "~/server/generic/derived/repo/rebuild";

import {
  inputReadsWrite,
  matchColumns,
  resolveInputTargets,
  writtenInputs,
} from "./write-targets";

const declaration = (
  inputs: EntityStoredDerivedDeclaration["inputs"],
): EntityStoredDerivedDeclaration => ({
  ...storedDerived("shipment", "eventSummary")!,
  inputs,
});

describe("stored derived inputs", () => {
  it("keeps every manifest input field the targeted refresh resolves through", () => {
    const inputs = entityStoredDerivedDeclarations().flatMap(
      (entry) => entry.inputs,
    );
    const fields = [
      "where",
      "except",
      "path",
      "json",
      "targetWhere",
      "capture",
    ] as const;
    expect(
      fields.filter((field) =>
        inputs.every((input) => input[field] === undefined),
      ),
    ).toEqual([]);
    for (const key of ["eventSummary", "dataQuality"])
      expect(storedDerived("shipment", key)?.inputs).toContainEqual(
        expect.objectContaining({
          table: "ShipmentObservation",
          match: { shipmentId: "id" },
        }),
      );
    const emailOrderKeyInput = storedDerived("shipment", "seller")?.inputs.find(
      (input) => input.table === "Email" && "orderKeys" in input.match,
    );
    expect(emailOrderKeyInput).toEqual({
      table: "Email",
      match: { orderKeys: "orderId" },
      columns: [
        "orderKeys",
        "mailKeysChecksum",
        "checksum",
        "ledgerPartyId",
        "sender",
        "deletedAt",
      ],
      json: { elements: true },
    });
    expect(previousKey(emailOrderKeyInput!, "orderKeys")).toBe("orderKeys[*]");
  });

  it("reaches `id` only where it is the primary key, so a limited step needs no DISTINCT", () => {
    const keyed = new Set(
      Object.values(schema)
        .filter((value) => is(value, PgTable))
        .map(getTableConfig)
        .filter((config) =>
          config.columns.some(({ name, primary }) => name === "id" && primary),
        )
        .map(({ name }) => name),
    );
    const steps = entityStoredDerivedDeclarations().flatMap((entry) => [
      ...entry.inputs.flatMap(
        (input) => input.paths?.flat() ?? input.path ?? [],
      ),
      ...entry.dependsOn.flatMap(({ path, through }) =>
        through
          ? [{ table: through.table, to: through.dependent }]
          : (path ?? []),
      ),
    ]);
    const tables = steps
      .filter(({ to }) => to === "id")
      .map(({ table }) => table);
    expect(tables).toContain("Email");
    expect(tables.filter((table) => !keyed.has(table))).toEqual([]);
  });

  it("gives every rebuild input a single match pair or a fixed target set", () => {
    expect(
      rebuildDeclarations().flatMap((entry) =>
        entry.inputs
          .filter(
            (input) =>
              matchColumns(input) === null && input.targetWhere === undefined,
          )
          .map((input) => `${entry.target} <- ${input.table}`),
      ),
    ).toEqual([]);
  });
});

describe("peers inputs", () => {
  it("share one targetWhere per declaration, since one lookup serves them all", () => {
    const declared = entityStoredDerivedDeclarations().flatMap((entry) => {
      const peers = entry.inputs.filter((input) => input.peers);
      return peers.length
        ? [new Set(peers.map((input) => JSON.stringify(input.targetWhere)))]
        : [];
    });
    expect(declared.length).toBeGreaterThan(0);
    for (const targets of declared) {
      expect(targets.size).toBe(1);
    }
    const sellerTargets = storedDerived("shipment", "seller")
      ?.inputs.filter((input) => input.peers)
      .map((input) => input.targetWhere);
    expect(sellerTargets?.length).toBeGreaterThan(0);
    expect(
      new Set(sellerTargets?.map((target) => JSON.stringify(target))),
    ).toEqual(
      new Set([
        JSON.stringify({
          deletedAt: null,
          purchaseId: null,
          purpose: "incoming",
        }),
      ]),
    );
  });
});

describe("writtenInputs", () => {
  const observation = {
    table: "ShipmentObservation",
    match: { shipmentId: "id" },
  };
  const scoped = {
    table: "ShipmentObservation",
    match: { shipmentId: "id" },
    columns: ["event"],
  };
  const excepting = {
    table: "ShipmentObservation",
    match: { id: "id" },
    except: ["searchText"],
  };
  const paused = {
    table: "ShipmentObservation",
    match: { id: "id" },
    capture: false as const,
    targetWhere: { deletedAt: null },
  };
  const other = { table: "Shipment", match: { id: "id" } };
  const entry = declaration([observation, scoped, excepting, paused, other]);

  it("skips inputs that no longer capture writes, even on create", () => {
    expect(inputReadsWrite(paused, { columns: ["event"], created: true })).toBe(
      false,
    );
    expect(
      writtenInputs(entry, {
        table: "ShipmentObservation",
        columns: [],
        created: true,
      }),
    ).toEqual([observation, scoped, excepting]);
  });

  it("respects declared and excepted columns", () => {
    expect(
      writtenInputs(entry, {
        table: "ShipmentObservation",
        columns: ["searchText"],
      }),
    ).toEqual([observation]);
    expect(
      writtenInputs(entry, {
        table: "ShipmentObservation",
        columns: ["supersededById"],
      }),
    ).toEqual([observation, excepting]);
    expect(
      writtenInputs(entry, {
        table: "ShipmentObservation",
        columns: ["event"],
      }),
    ).toEqual([observation, scoped, excepting]);
    expect(
      writtenInputs(entry, { table: "Purchase", columns: ["event"] }),
    ).toEqual([]);
  });
});

function recordingMockDb(
  respond: (sqlText: string, params: unknown[]) => { value: string }[],
) {
  const queries: { text: string; params: unknown[] }[] = [];
  const db = createDatabase(() => {
    const pgClient = fromPartial<pg.Client>({
      query: async (config: string | pg.QueryConfig, values?: unknown[]) => {
        const text = typeof config === "string" ? config : config.text;
        const params =
          typeof config === "string"
            ? (values ?? [])
            : (config.values ?? values ?? []);
        queries.push({ text, params });
        const rows = respond(text, params);
        return {
          rows,
          rowCount: rows.length,
          command: "SELECT",
          oid: 0,
          fields: [],
        };
      },
    });
    const client = drizzle({ client: pgClient });
    return { client, withConnection: (fn) => fn(client) };
  });
  return { db, queries };
}

describe("resolveInputTargets path + targetWhere scoping", () => {
  const emailProjection = storedDerived("email", "emailProjection")!;
  const purchaseInput = emailProjection.inputs.find(
    (input) => input.table === "Purchase",
  )!;
  const PURCHASE_ID = "00000000-0000-4000-8000-000000000001";
  const EMAIL_A = "00000000-0000-4000-8000-000000000010";
  const EMAIL_B = "00000000-0000-4000-8000-000000000011";

  it("follows path through EmailPurchaseLink instead of scanning Email when both path and targetWhere are set", async () => {
    const { db, queries } = recordingMockDb((text) => {
      if (text.includes('"EmailPurchaseLink"')) {
        return [{ value: EMAIL_A }, { value: EMAIL_B }];
      }
      if (text.includes('FROM "Email"')) {
        return [{ value: EMAIL_A }, { value: EMAIL_B }];
      }
      throw new Error(`Unexpected query: ${text}`);
    });

    const ids = await resolveInputTargets(
      db,
      emailProjection,
      purchaseInput,
      { table: "Purchase", ids: [PURCHASE_ID], columns: ["vendorId"] },
      250,
    );

    expect(ids).toEqual([EMAIL_A, EMAIL_B]);
    expect(queries).toHaveLength(2);
    expect(queries[0]!.text).toContain('FROM "EmailPurchaseLink"');
    expect(queries[1]!.text).toContain('FROM "Email"');
    expect(queries[1]!.text).toContain('"target"."id" = ANY(');
    expect(queries[1]!.text).toContain('"target"."deletedAt" IS NULL');
  });

  it("returns empty without scanning Email when a written Purchase has no linked emails", async () => {
    const { db, queries } = recordingMockDb((text) => {
      if (text.includes('"EmailPurchaseLink"')) return [];
      throw new Error(
        `Should not query Email when path yields 0 rows: ${text}`,
      );
    });

    const ids = await resolveInputTargets(
      db,
      emailProjection,
      purchaseInput,
      { table: "Purchase", ids: [PURCHASE_ID], columns: ["orderId"] },
      250,
    );

    expect(ids).toEqual([]);
    expect(queries).toHaveLength(1);
    expect(queries[0]!.text).toContain('FROM "EmailPurchaseLink"');
  });

  it("still uses targetWhere directly when an input declares targetWhere without a path", async () => {
    const projectRollups = storedDerived("project", "rollups")!;
    const targetOnlyInput = projectRollups.inputs.find(
      (input) => input.targetWhere && !input.path && !input.paths,
    )!;
    const HOUSEHOLD_PROJECT_ID = "00000000-0000-4000-8000-000000000099";
    const { db, queries } = recordingMockDb(() => [
      { value: HOUSEHOLD_PROJECT_ID },
    ]);

    const ids = await resolveInputTargets(
      db,
      projectRollups,
      targetOnlyInput,
      { table: targetOnlyInput.table, ids: [PURCHASE_ID], columns: ["id"] },
      250,
    );

    expect(ids).toEqual([HOUSEHOLD_PROJECT_ID]);
    expect(queries).toHaveLength(1);
    expect(queries[0]!.text).toContain('FROM "Project"');
  });

  it("ignores previous match values when neither the match column nor any where column changed on a live update", async () => {
    const productSearch = storedDerived("product", "searchDocument")!;
    const derivativeInput = productSearch.inputs.find(
      (input) => input.table === "ImageDerivative",
    )!;
    const DERIVATIVE_ID = "00000000-0000-4000-8000-000000000021";
    const IMAGE_ID = "00000000-0000-4000-8000-000000000022";
    const PRODUCT_ID = "00000000-0000-4000-8000-000000000023";

    // pending -> pending update on `key` (neither `imageId` nor `status`/`purpose` changed):
    // seedValues returns [] because status <> 'ready', and previous must not resurrect IMAGE_ID.
    const pendingMock = recordingMockDb((text) => {
      if (text.includes('FROM "ImageDerivative"')) return [];
      throw new Error(
        `Should not traverse attachments for non-matching pending update: ${text}`,
      );
    });
    expect(
      await resolveInputTargets(
        pendingMock.db,
        productSearch,
        derivativeInput,
        {
          table: "ImageDerivative",
          ids: [DERIVATIVE_ID],
          columns: ["key"],
          created: false,
          previous: { imageId: [IMAGE_ID] },
        },
        250,
      ),
    ).toEqual([]);
    expect(pendingMock.queries).toHaveLength(1);

    // DELETE (created: true) still uses previous.imageId so removing a ready cutout refreshes.
    const deleteMock = recordingMockDb((text) => {
      if (text.includes('FROM "ImageDerivative"')) return [];
      if (text.includes('FROM "EntityAttachment"'))
        return [{ value: PRODUCT_ID }];
      if (text.includes('FROM "Product"')) return [{ value: PRODUCT_ID }];
      throw new Error(`Unexpected query: ${text}`);
    });
    expect(
      await resolveInputTargets(
        deleteMock.db,
        productSearch,
        derivativeInput,
        {
          table: "ImageDerivative",
          ids: [DERIVATIVE_ID],
          columns: [],
          created: true,
          previous: { imageId: [IMAGE_ID] },
        },
        250,
      ),
    ).toEqual([PRODUCT_ID]);
  });
});

describe("borrowed Product cover search dependencies", () => {
  const stepTablesOf = (
    inputs: EntityStoredDerivedDeclaration["inputs"],
    table: string,
    whereKind?: string,
  ) =>
    inputs
      .filter(
        (input) =>
          input.table === table &&
          (whereKind === undefined || input.where?.entityKind === whereKind),
      )
      .flatMap((input) => {
        const paths = input.paths?.length ? input.paths : [input.path ?? []];
        return paths.map((steps) => ({
          match: input.match,
          steps,
        }));
      });

  it("covers every searchable entity's Product display-source paths, inherited edges, and cutout eligibility", () => {
    for (const entity of searchableEntities) {
      const searchDecl = storedDerived(entity, "searchDocument")!;
      expect(searchDecl, `${entity} missing searchDocument`).toBeDefined();

      const productBindings = imageDisplayBindings[entity].filter(
        (binding) => binding.targetEntity === "product",
      );
      const borrowsProduct =
        productBindings.length > 0 ||
        entity === "shipment" ||
        entity === "sourceTransactionRecord";

      const attachmentPaths = stepTablesOf(
        searchDecl.inputs,
        "EntityAttachment",
        "product",
      );
      const hasDerivativeInput = searchDecl.inputs.some(
        (input) =>
          input.table === "ImageDerivative" &&
          input.where?.purpose === "transparent" &&
          input.where?.status === "ready",
      );

      // Cutout-eligible searchable entities with own or borrowed Product covers
      // must declare ready transparent ImageDerivative inputs; others must not.
      const shouldWatchCutouts =
        CUTOUT_ELIGIBLE_ENTITY_KINDS.has(entity) &&
        (borrowsProduct || entityManifest[entity].images.storage !== false);
      expect(hasDerivativeInput, `${entity} ImageDerivative input`).toBe(
        shouldWatchCutouts,
      );

      if (!borrowsProduct) continue;

      expect(
        attachmentPaths.length,
        `${entity} must declare Product EntityAttachment search inputs`,
      ).toBeGreaterThan(0);

      // Every declared display-source edge's intermediate table must appear in
      // at least one Product EntityAttachment dependency path.
      for (const binding of productBindings) {
        let current: Entity = entity;
        for (const key of binding.relationPath) {
          const relationships: readonly EntityRelationship[] =
            entityManifest[current].relationships;
          const relation = relationships.find(
            (candidate) => candidate.key === key,
          )!;
          if (!("steps" in relation.provenance)) {
            throw new Error(
              `Expected local-path provenance for ${current}.${key}`,
            );
          }
          for (const step of relation.provenance.steps) {
            const [edgeTable] = step.edge.split(".");
            if (!edgeTable || edgeTable === "Product") continue;
            const tableName = edgeTable.startsWith("EntityLink[")
              ? "EntityLink"
              : edgeTable;
            const covered =
              tableName === entityManifest[entity].dbTable
                ? attachmentPaths.some(
                    ({ match, steps }) =>
                      (steps.length === 0 &&
                        Object.values(match).some((col) => col !== "id")) ||
                      steps.some((s) => s.table === tableName),
                  )
                : attachmentPaths.some(({ steps }) =>
                    steps.some((s) => s.table === tableName),
                  );
            expect(
              covered,
              `${entity} searchDocument missing ${tableName} for ${binding.ruleId}`,
            ).toBe(true);
          }
          current = relation.target;
        }
      }
    }

    // Specific resolver-only and inherited paths beyond plain FK edges:
    const shipmentAttachments = stepTablesOf(
      storedDerived("shipment", "searchDocument")!.inputs,
      "EntityAttachment",
      "product",
    );
    expect(
      shipmentAttachments.some(({ steps }) =>
        steps.some(
          (step) =>
            step.table === "ShipmentItem" &&
            step.from === "productId" &&
            step.to === "shipmentId",
        ),
      ),
    ).toBe(true);

    const taskAttachments = stepTablesOf(
      storedDerived("task", "searchDocument")!.inputs,
      "EntityAttachment",
      "product",
    );
    expect(
      taskAttachments.some(({ steps }) =>
        steps.some(
          (step) =>
            step.table === "Task" &&
            step.from === "parentTaskId" &&
            step.to === "id",
        ),
      ),
    ).toBe(true);

    const projectAttachments = stepTablesOf(
      storedDerived("project", "searchDocument")!.inputs,
      "EntityAttachment",
      "product",
    );
    expect(
      projectAttachments.some(({ steps }) =>
        steps.some(
          (step) =>
            step.table === "Purchase" &&
            step.from === "id" &&
            step.to === "defaultProjectId",
        ),
      ),
    ).toBe(true);
    expect(
      projectAttachments.some(({ steps }) =>
        steps.some(
          (step) => step.table === "Task" && step.to === "parentTaskId",
        ),
      ),
    ).toBe(true);
    expect(
      projectAttachments.some(({ steps }) =>
        steps.some(
          (step) => step.table === "Task" && step.from === "parentTaskId",
        ),
      ),
    ).toBe(true);
  });
});
