import { globSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { entityKernelFacts } from "@cubby/schemas/entity-manifest";
import { describe, expect, it } from "vite-plus/test";

import {
  callOrder,
  GUARDED_TABLES,
  guardedWrites,
  type GuardedTable,
  readWebFile,
  runtimeWebFiles,
  unguardedRowWrites,
  WEB_ROOT,
  type Write,
} from "./write-boundary";

const EVENTS =
  "src/domains/financial-transaction/server/repo/purchase-event-mutations.ts";
const SHORTCODES = "src/server/generic/shortcode/repo/shortcode-utils.ts";
const ENTITY_PATCH = "src/server/entity-kernel/repo/entity-patch.ts";
const MERGE = "src/server/generic/merge/repo/core.ts";
const REMOVAL = "src/server/generic/removal/repo/entity.ts";
const DISPOSITIONS = "src/server/generic/removal/repo/dispositions.ts";
const SHARED_ROW_WRITE = "src/server/entity-kernel/repo/guarded-row-write.ts";

const PURCHASE_OR_ALLOCATION = ["FinancialTransactionAllocation", "Purchase"];
const PURCHASE_OR_SHIPMENT = ["Purchase", "Shipment"];

/**
 * Every write to a guarded table outside its owner, one entry per call site.
 * Most index a table registry by entity, so they can reach a guarded table;
 * `GUARD_STEPS` pins the guard each of those runs.
 */
const AUDITED_WRITES: readonly Write[] = [
  {
    file: EVENTS,
    fn: "createPurchaseEventRecords",
    write: ".insert(financialTransactionAllocation)",
    tables: ["FinancialTransactionAllocation"],
  },
  {
    file: EVENTS,
    fn: "updateSinglePurchaseEventRow",
    write: ".update(financialTransactionAllocation)",
    tables: ["FinancialTransactionAllocation"],
  },
  {
    file: EVENTS,
    fn: "updatePurchaseEventRecordsReturning",
    write: "moneyPatchSql(…)",
    tables: PURCHASE_OR_ALLOCATION,
    unless: 'entity === "purchase"',
  },
  {
    file: EVENTS,
    fn: "rejectPurchaseEventWhere",
    write: ".update(table)",
    tables: PURCHASE_OR_ALLOCATION,
    unless: 'entity === "purchase"',
  },
  {
    file: EVENTS,
    fn: "updatePurchaseEventWhere",
    write: expect.stringMatching(/^UPDATE "\S+" SET \$\{sql\.join\( authored/u),
    tables: PURCHASE_OR_ALLOCATION,
  },
  {
    // The whole SET clause: another column here is a new write.
    file: "src/domains/shipment/server/repo/shipment-vendor.ts",
    fn: "refreshShipmentSellers",
    write:
      'UPDATE "Shipment" target SET "resolvedSellerVendorId" = c.seller_id',
    tables: ["Shipment"],
  },
  {
    file: "src/domains/vendor/server/repo/vendor.ts",
    fn: "foldPurchases",
    write: 'repointEdge("Purchase.vendorId")',
    tables: ["Purchase"],
  },
  {
    file: "src/server/entity-kernel/repo/column-update.ts",
    fn: "updateColumns",
    write: "bulkPatchEntities(…)",
    tables: PURCHASE_OR_SHIPMENT,
  },
  {
    // Safe only while `recordEmojiField` names no protected column (below).
    file: "src/server/entity-kernel/repo/entity-emoji.ts",
    fn: "writeRecordEmoji",
    write:
      'UPDATE "Purchase|Shipment" SET "${entityKernelFacts[entity].recordEmojiField}" = ${value}',
    tables: PURCHASE_OR_SHIPMENT,
  },
  ...["hard", "soft"].map(() => ({
    file: REMOVAL,
    fn: "removeEntity",
    write: "removeRows(…)",
    tables: PURCHASE_OR_SHIPMENT,
  })),
  {
    file: SHORTCODES,
    fn: "insertManyWithShortcode",
    write: "insertPayloadsWithIdentities(…)",
    tables: PURCHASE_OR_SHIPMENT,
  },
  {
    file: SHORTCODES,
    fn: "insert",
    write: ".insert(table)",
    tables: PURCHASE_OR_SHIPMENT,
  },
  {
    file: "tooling/scenarios/performance.ts",
    fn: "seedPerformanceCorpus",
    write: 'createPurchaseEventRecords("FinancialTransactionAllocation")',
    tables: ["FinancialTransactionAllocation"],
  },
];

const ROW_WRITE = "writeRowsWithIdentityGuard";
const DEFER = "deferPurchaseVendorOrderIdentity";

/** Calls each generic writer must make, in this order. */
const GUARD_STEPS: readonly { file: string; fn: string; steps: string[] }[] = [
  {
    file: SHARED_ROW_WRITE,
    fn: ROW_WRITE,
    steps: ["loadGuards", "writeShipmentIdentityRows"],
  },
  {
    file: SHORTCODES,
    fn: "insertManyWithShortcode",
    steps: [
      "loadShipmentIdentityGuard",
      "lockShipmentWrites",
      "insertPayloadsWithIdentities",
      "finalizeInsertedEntityGuards",
    ],
  },
  {
    file: SHORTCODES,
    fn: "insert",
    steps: [
      "loadShipmentIdentityGuard",
      "lockShipmentWrites",
      "insert",
      "finalizeInsertedEntityGuards",
    ],
  },
  {
    file: SHORTCODES,
    fn: "finalizeInsertedEntityGuards",
    steps: ["loadPurchaseOrderIdentityGuard", DEFER, "settleShipmentRows"],
  },
  {
    file: EVENTS,
    fn: "updatePurchaseEventRecordsReturning",
    steps: ["patchPurchaseRowsWithOrderIdentity", "moneyPatchSql"],
  },
  { file: EVENTS, fn: "updatePurchaseEventWhere", steps: ["execute", DEFER] },
  { file: ENTITY_PATCH, fn: "patchEntityRows", steps: [ROW_WRITE, DEFER] },
  { file: ENTITY_PATCH, fn: "bulkPatchEntities", steps: [ROW_WRITE, DEFER] },
  { file: MERGE, fn: "repointEdge", steps: ["repointGuardedColumn"] },
  { file: MERGE, fn: "finalizeMerge", steps: [ROW_WRITE] },
  { file: REMOVAL, fn: "removeRows", steps: [ROW_WRITE] },
  { file: DISPOSITIONS, fn: "detach", steps: [ROW_WRITE] },
  { file: DISPOSITIONS, fn: "repointGuardedColumn", steps: [ROW_WRITE, DEFER] },
  {
    file: DISPOSITIONS,
    fn: "applyMergePolicy",
    steps: ["repointGuardedColumn"],
  },
  {
    file: "src/server/ai/fields/fill-job.ts",
    fn: "writeFieldValue",
    steps: [ROW_WRITE, DEFER],
  },
  {
    file: "src/server/ai/fields/repo/direct-field-actions.ts",
    fn: "applyDirectFieldAuthorityAction",
    steps: [ROW_WRITE, DEFER],
  },
];

/** The steps `source` runs in order, stopping at the first one missing. */
function stepsRun(
  { file, fn, steps }: (typeof GUARD_STEPS)[number],
  source: string,
) {
  const run: string[] = [];
  for (const call of callOrder(file, source, fn))
    if (call === steps[run.length]) run.push(call);
  return run;
}

const writesIn = (source: string) => guardedWrites("src/sample.ts", source);

/** Honest ways to write table `s` ("N"), touching its protected column `c`. */
const writeForms = (s: string, n: string, c: string) => [
  // Drizzle, by table reference
  `tx.insert(${s}).values(row);`,
  `tx.update(${s}).set({ ${c}: next }).where(eq(${s}.id, id));`,
  `tx.delete(${s}).where(eq(${s}.id, id));`,
  `import { ${s} as t } from "~/server/db/schema";\ntx.insert(t).values(row);`,
  `import * as tables from "~/server/db/schema";\ntx.insert(tables.${s}).values(row);`,
  `const t = ${s};\nconst u = t;\ntx.delete(u);`,
  `const { ${s}: t } = schema;\ntx.delete(t);`,
  `const { ${s}: t } = await import("~/server/db/schema");\ntx.delete(t);`,
  `const key = "${s}" as const;\ntx.delete(schema[key]);`,
  `let t = expense;\nt = ${s};\ntx.delete(t);`,
  `const f = () => { let t; t = ${s}; return tx.delete(t); };`,
  `const n = base + 1 + (await tx.delete(${s})).rowCount;`,
  `tx.insert(isOther ? expense : ${s}).values(row);`,
  `const held = { db: { table: ${s} } };\nconst { db: { table: t } } = held;\ntx.delete(t);`,
  `const held = { table: ${s} };\ntx.delete(held.table);`,
  `const byKind = { a: expense, b: ${s} };\nconst f = (kind: Kind) => tx.delete(byKind[kind]);`,
  `for (const t of [expense, ${s}]) await tx.delete(t);`,
  `const { delete: remove } = tx;\nremove(${s});`,
  `const read = () => { const t = expense; return tx.delete(t); };\nconst f = () => { const t = ${s}; return tx.delete(t); };`,
  // Patches that carry, or could carry, the protected column
  `tx.update(${s}).set({ ...patch });`,
  `const f = (patch: Patch) => tx.update(${s}).set(patch);`,
  `const patch = { ${c}: next };\ntx.update(${s}).set(patch);`,
  `const patch: Patch = { notes: "" };\npatch.${c} = next;\ntx.update(${s}).set(patch);`,
  `const patch: Patch = { notes: "" };\nObject.assign(patch, { ${c}: next });\ntx.update(${s}).set(patch);`,
  `const patch: Patch = { notes: "" };\nconst same = patch;\nsame.${c} = next;\ntx.update(${s}).set(patch);`,
  `const patch: Patch = { notes: "" };\naddIdentity(patch);\ntx.update(${s}).set(patch);`,
  `const safe = () => { const patch = { notes: "" }; return patch; };\nconst f = () => { const patch = { ${c}: next }; return tx.update(${s}).set(patch); };`,
  `const key = "${c}";\ntx.update(${s}).set({ [key]: next });`,
  `const query = tx.update(${s});\nquery.set({ ${c}: next });`,
  // Batch and row helpers
  `insertAndReturn(tx, ${s}, row);`,
  `insertPayloadWithIdentity(tx, ${s}, kind, row);`,
  `insertPayloadsWithIdentities(tx, ${s}, kind, [row]);`,
  `updateManyAndReturn(tx, ${s}, { key: "id", changes });`,
  `batchUpdateWithCaseWhen(tx, ${s}, updates);`,
  `tx.execute(moneyPatchSql(${s}, patches));`,
  `patches.moneyPatchSql(${s}, rows);`,
  `removeRows(tx, { table: ${s}, where, mode: "soft" }, now);`,
  `updateAndReturn(tx, ${s}, { ${c}: next }, where);`,
  `updateLiveAndReturn(tx, ${s}, patch, id);`,
  `patchEntityRows(db, actor, { entity, table: ${s}, fields }, ids, { ${c}: next });`,
  `bulkPatchEntities(db, actor, { entity, table: ${s} }, ids, patch);`,
  `import { insertAndReturn as add } from "~/server/db/helpers/crud";\nadd(tx, ${s}, row);`,
  `repointEdge(tx, "vendor", "${n}.${c}", { from, to, liveOnly: true });`,
  // SQL text
  `tx.execute(sql\`INSERT INTO "${n}" (id) VALUES (\${id})\`);`,
  `tx.execute(sql\`insert into ${n} (id) values (\${id})\`);`,
  `tx.execute(sql\`UPDATE "${n}" SET "${c}" = \${next}\`);`,
  `tx.execute(sql\`UPDATE ONLY public."${n}" AS "a b" SET "${c}" = \${next}\`);`,
  `tx.execute(sql\`UPDATE "public"."${n}" t SET ("${c}", "x") = (NULL, NULL)\`);`,
  `tx.execute(sql\`DELETE FROM "${n}" WHERE id = \${id}\`);`,
  `tx.execute(sql\`DELETE /* why */ FROM -- note\n "${n}"\`);`,
  `tx.execute(sql\`MERGE INTO "${n}" t USING src ON true WHEN MATCHED THEN DELETE\`);`,
  `tx.execute(sql\`TRUNCATE TABLE "${n}"\`);`,
  `tx.execute(sql\`WITH gone AS (DELETE FROM "${n}" RETURNING id) SELECT * FROM gone\`);`,
  `client.query('UPDATE public."${n}" SET "${c}" = $1', [next]);`,
  // SQL text with the table interpolated or concatenated
  `tx.execute(sql\`INSERT INTO \${${s}} (id) VALUES (\${id})\`);`,
  `tx.execute(sql\`UPDATE \${schema.${s}} SET "${c}" = \${next}\`);`,
  `const t = ${s};\ntx.execute(sql\`DELETE FROM \${t} WHERE id = \${id}\`);`,
  `const t = sql.identifier("${n}");\ntx.execute(sql\`DELETE FROM \${t}\`);`,
  `tx.execute(sql\`UPDATE \${sql.identifier(getTableName(${s}))} SET "${c}" = 1\`);`,
  `const t = sql.raw('public."${n}"');\ntx.execute(sql\`INSERT INTO \${t} (id) VALUES (1)\`);`,
  `const t = sql\`"${n}"\`;\ntx.execute(sql\`UPDATE \${t} x SET "${c}" = 1\`);`,
  `const held = { t: sql.identifier("${n}") };\ntx.execute(sql\`DELETE FROM \${held.t}\`);`,
  `client.query(\`UPDATE "\${getTableName(${s})}" SET "${c}" = 1\`);`,
  `tx.execute(sql.raw('UPDATE "' + getTableName(${s}) + '" SET "${c}" = NULL'));`,
  `const verb = "DELETE FROM ";\nconst t = '"${n}"';\ntx.execute(sql.raw(verb + t));`,
];

const readForms = (s: string, n: string) => [
  `tx.select().from(${s}).where(eq(${s}.id, id));`,
  `tx.execute(sql\`SELECT 1 FROM \${${s}} t JOIN "${n}" u ON u.id = t.id FOR UPDATE\`);`,
  `tx.execute(sql\`UPDATE "Vendor" /* ${n} */ SET name = (SELECT id FROM "${n}")\`);`,
  `tx.execute(sql\`DELETE FROM "${n}Extra" WHERE id = \${id}\`);`,
  `const read = () => { const t = ${s}; return tx.select().from(t); };\nconst f = () => { const t = expense; return tx.delete(t); };`,
  `const message = "Failed to update ${n} metadata";`,
  `// Never call tx.delete(${s}) here.`,
];

describe("table write boundary", () => {
  it("lets only the owner and the audited sites write a guarded table", () => {
    const files = runtimeWebFiles();
    expect(files).toEqual(
      expect.arrayContaining(GUARDED_TABLES.map(({ owner }) => owner)),
    );
    expect(
      files.flatMap((file) => guardedWrites(file, readWebFile(file))),
    ).toEqual(AUDITED_WRITES);
    expect(["emoji", null]).toContain(
      entityKernelFacts.shipment.recordEmojiField,
    );
    expect(["emoji", null]).toContain(
      entityKernelFacts.purchase.recordEmojiField,
    );
  }, 60_000);

  it.each(GUARD_STEPS)("runs every guard step in order: $fn", (guard) => {
    const source = readWebFile(guard.file);
    expect(stepsRun(guard, source)).toEqual(guard.steps);
    // Dropping any one step is noticed.
    for (const step of guard.steps)
      expect(
        stepsRun(guard, source.replaceAll(`${step}(`, "skipped(")),
      ).not.toEqual(guard.steps);
    const { file, fn, steps } = guard;
    expect(
      steps[0] === ROW_WRITE ? unguardedRowWrites(file, source, fn) : [],
    ).toEqual([]);
  });

  it("notices a row write that leaves the shared guard", () => {
    const merge = `
      import { loadShipmentIdentityGuard } from "~/server/entity-kernel/plugins";
      import { writeRowsWithIdentityGuard } from "~/server/entity-kernel/repo/guarded-row-write";
      export const finalizeMerge = async (tx, table, ids, patch) => {
        await writeRowsWithIdentityGuard(tx, {
          loadGuards: loadShipmentIdentityGuard,
          write: (target) => tx.update(table).set(patch).where(target).returning(),
        });
      };
    `;
    const unguarded = (source: string) =>
      unguardedRowWrites(MERGE, source, "finalizeMerge");
    expect(unguarded(merge)).toEqual([]);
    for (const [from, to] of [
      ["await writeRowsWithIdentityGuard(", "await writeDirectly("],
      ["};\n    ", "await tx.delete(table).where(inArray(table.id, ids)); };"],
      ["loadGuards: loadShipmentIdentityGuard", "loadGuards: () => stubs"],
      [".where(target)", ".where(inArray(table.id, ids))"],
      [
        "(target) => tx.update(table).set(patch).where(target).returning()",
        "async (target) => { await tx.select().from(table).where(target); return tx.update(table).set(patch); }",
      ],
    ] as const) {
      expect(merge).toContain(from);
      expect(unguarded(merge.replace(from, to))).toHaveLength(1);
    }
  });

  it("notices when an audited site changes", () => {
    const [vendor, emoji] = [
      "src/domains/shipment/server/repo/shipment-vendor.ts",
      "src/server/entity-kernel/repo/entity-emoji.ts",
    ];
    for (const [file, from, to] of [
      [vendor, "= c.seller_id", '= c.seller_id, "carrierId" = c.carrier_id'],
      [emoji, "sql.identifier(field)", 'sql.identifier("trackingNumber")'],
      [emoji, "if (!field) return null;", 'field = "trackingNumber";'],
      [EVENTS, '} else if (entity === "purchase") {', "} else if (other) {"],
    ] as const) {
      const source = readWebFile(file);
      expect(source).toContain(from);
      const audited = AUDITED_WRITES.filter((write) => write.file === file);
      expect(guardedWrites(file, source)).toEqual(audited);
      expect(guardedWrites(file, source.replaceAll(from, to))).not.toEqual(
        audited,
      );
    }
  });

  describe.each(GUARDED_TABLES)("$sqlName", (table: GuardedTable) => {
    const { symbol, sqlName, columns, entityWrites } = table;

    const tablesWritten = (source: string) =>
      writesIn(source).flatMap(({ tables }) => tables);

    it("catches every ordinary form of write", () => {
      const forms = writeForms(symbol, sqlName, columns?.[0] ?? "note");
      const missed = forms.filter(
        (source) => !tablesWritten(source).includes(sqlName),
      );
      expect(missed).toEqual([]);
    });

    it("catches a write through a key known only at run time", () => {
      for (const source of [
        "const f = (key: string) => tx.delete(schema[key]);",
        'import * as tables from "~/server/db/schema";\nconst f = (key: string) => tx.insert(tables[key]);',
      ])
        expect(writesIn(source)[0]?.tables).toContain(sqlName);
    });

    it("catches a table inside wrapped or variable-held options", () => {
      const options = `{ table: ${symbol}, where, mode: "soft" }`;
      for (const source of [
        `removeRows(tx, ${options} as const, now);`,
        `const options = ${options};\nremoveRows(tx, options, now);`,
        `const spec = { table: ${symbol}, fields };\npatchEntityRows(db, actor, spec, ids, patch);`,
      ])
        expect(writesIn(source)[0]?.tables).toEqual([sqlName]);
    });

    it("follows a name assigned after its declaration", () => {
      const column = columns?.[0] ?? "purchaseId";
      for (const source of [
        `const removeRows = async (tx, options) => {};\nremoveRows(tx, { table: ${symbol} });`,
        `let run;\nrun = insertAndReturn;\nrun(tx, ${symbol}, row);`,
        `let run = read;\nrun = insertAndReturn;\nrun(tx, ${symbol}, row);`,
        `let edge;\nedge = "${sqlName}.${column}";\nrepointEdge(tx, "vendor", edge, ids);`,
        `let name = "Other";\nname = "${sqlName}";\ntx.execute(sql\`DELETE FROM \${sql.identifier(name)}\`);`,
      ])
        expect(writesIn(source)[0]?.tables).toEqual([sqlName]);
    });

    it("follows a reassigned table name into SQL text", () => {
      for (const source of [
        `let t = '"Other"';\nt = '"${sqlName}"';\ntx.execute(sql.raw("DELETE FROM " + t));`,
        `let t = 'public."Other"';\nt = 'public."${sqlName}"';\ntx.execute(sql\`DELETE FROM \${t}\`);`,
        `let verb = "DELETE FROM ";\nverb = "SELECT ";\ntx.execute(sql.raw(verb + '"${sqlName}"'));`,
        `let q = "DELETE FROM ";\nq = q + '"${sqlName}"';\ntx.execute(sql.raw(q));`,
        `let t = "Other";\nt = ${symbol};\ntx.execute(sql\`DELETE FROM \${sql.identifier(t)}\`);`,
        `let q = "DELETE FROM ";\nq += '"${sqlName}"';\ntx.execute(sql.raw(q));`,
        `tx.execute(sql\`DELETE FROM \${sql.identifier(c ? "Other" : "${sqlName}")}\`);`,
        `const t = c ? '"${sqlName}"' : '"Other"';\ntx.execute(sql.raw("DELETE FROM " + t));`,
        `const t = name ?? '"${sqlName}"';\ntx.execute(sql.raw("DELETE FROM " + t));`,
        `repointEdge(tx, "vendor", c ? "Other.id" : "${sqlName}.${columns?.[0] ?? "purchaseId"}", ids);`,
      ])
        expect(writesIn(source)[0]?.tables).toEqual([sqlName]);
    });

    it("trusts no key that could name a protected column or table", () => {
      const column = columns?.[0] ?? "purchaseId";
      expect(
        writesIn(
          `let k = "notes";\nk = "${column}";\nconst key = k;\ntx.update(${symbol}).set({ [key]: next });`,
        )[0]?.tables,
      ).toEqual([sqlName]);
      expect(
        writesIn(
          'let k = "expense";\nk = kind;\nconst key = k;\ntx.delete(schema[key]);',
        )[0]?.tables,
      ).toContain(sqlName);
    });

    it("catches a run-time key into a renamed schema", () => {
      for (const source of [
        "const f = (ctx: Ctx, key: string) => tx.delete(ctx.schema[key]);",
        'import { schema as db } from "~/server/db/schema";\nconst f = (key: string) => tx.delete(db[key]);',
        "const s = schema;\nconst f = (key: string) => tx.delete(s[key]);",
        "const f = (key: string) => tx.delete(schema?.[key]);",
      ])
        expect(writesIn(source)[0]?.tables).toContain(sqlName);
    });

    it("allows reads, other tables and prose", () => {
      const flagged = readForms(symbol, sqlName).flatMap(writesIn);
      expect(flagged).toEqual([]);
    });

    it("protects exactly the listed columns", () => {
      const patches = (patch: string) => [
        ...writesIn(`tx.update(${symbol}).set({ ${patch} });`),
        ...writesIn(`const p = { ${patch} };\ntx.update(${symbol}).set(p);`),
        ...writesIn(`updateAndReturn(tx, ${symbol}, { ${patch} }, where);`),
      ];
      for (const column of columns ?? ["anything"])
        expect(patches(`${column}: next`)).toHaveLength(3);
      expect(patches("notes: next, updatedAt: now")).toHaveLength(
        columns ? 0 : 3,
      );
      expect(writesIn(`touchUpdatedAt(tx, ${symbol}, [id]);`)).toHaveLength(
        columns ? 0 : 1,
      );
    });

    it("catches helpers that take the entity key", () => {
      const helpers = {
        FinancialTransactionAllocation: [
          "createPurchaseEventRecord",
          "updatePurchaseEventWhere",
          "updatePurchaseEventRecordsReturning",
          "rejectPurchaseEventWhere",
          "events.insertPurchaseEventRows",
        ],
        purchase: [
          "insertWithShortcode",
          "insertManyWithShortcode",
          "findOrCreateWithShortcode",
        ],
        shipment: [
          "insertWithShortcode",
          "insertManyWithShortcode",
          "findOrCreateWithShortcode",
        ],
      }[entityWrites?.entity ?? ""];
      for (const helper of helpers ?? [])
        for (const source of [
          `${helper}(tx, "${entityWrites!.entity}", row);`,
          `const run = ${helper};\nconst key = "${entityWrites!.entity}";\nrun(tx, key, row);`,
          `let key = "expense";\nkey = "${entityWrites!.entity}";\n${helper}(tx, key, row);`,
          `${helper}(tx, c ? "expense" : "${entityWrites!.entity}", row);`,
        ])
          expect(writesIn(source)[0]?.tables).toEqual([sqlName]);
    });
  });

  it("catches a write through a table registry", () => {
    for (const [source, tables] of [
      ["tx.insert(SHORTCODE_TABLE.shipment);", ["Shipment"]],
      [
        "const f = (e: Kind) => { const t = SHORTCODE_TABLE[e]; return tx.update(t).set({ notes }); };",
        [],
      ],
      [
        "const f = (e: Kind) => { const t = SHORTCODE_TABLE[e]; return tx.update(t).set(patch); };",
        PURCHASE_OR_SHIPMENT,
      ],
      [
        "const f = (e: Kind) => { const { table } = purchaseEventTables[e]; return tx.update(table).set(patch); };",
        PURCHASE_OR_ALLOCATION,
      ],
      ["tx.delete(purchaseEventTables.purchase.target.table);", ["Purchase"]],
      [
        'import { purchaseEventTables as t } from "./purchase-event-records";\ntx.delete(t["FinancialTransactionAllocation"].table);',
        ["FinancialTransactionAllocation"],
      ],
      ["tx.insert(purchaseEventTables.expense.table);", []],
    ] as const)
      expect(writesIn(source).flatMap((write) => write.tables)).toEqual(tables);
  });

  it("accepts no guard a name might not hold", () => {
    const write =
      "write: (target) => tx.update(table).set(patch).where(target)";
    for (const body of [
      `let guard = writeRowsWithIdentityGuard; guard = noop; guard(tx, { loadGuards: loadShipmentIdentityGuard, ${write} });`,
      `let load = loadShipmentIdentityGuard; load = noop; writeRowsWithIdentityGuard(tx, { loadGuards: load, ${write} });`,
    ])
      expect(
        unguardedRowWrites("src/x.ts", `function f() { ${body} }`, "f"),
      ).toHaveLength(1);
    expect(
      callOrder(
        "src/x.ts",
        "function f() { let defer = deferPurchaseVendorOrderIdentity; defer = noop; defer(tx); }",
        "f",
      ),
    ).toEqual(["defer"]);
  });

  it.each([
    { filter: "both(target, subset)", count: 0 },
    { filter: "both(subset)", count: 1 },
    { filter: "or(target, subset)", count: 1 },
    { filter: "untrusted(target, subset)", count: 1 },
  ])(
    "checks guarded row updates narrowed with $filter",
    ({ filter, count }) => {
      expect(
        unguardedRowWrites(
          "src/x.ts",
          `
      import { and as both, or } from "drizzle-orm";
      import { and as untrusted } from "./somewhere-else";
      function f() {
        return writeRowsWithIdentityGuard(tx, {
          loadGuards: loadShipmentIdentityGuard,
          write: (target) => tx.update(table).set(patch).where(${filter}),
        });
      }
    `,
          "f",
        ),
      ).toHaveLength(count);
    },
  );

  it("finishes on names that refer to themselves", () => {
    const repeat = (line: string) => Array(24).fill(line).join("\n");
    const start = performance.now();
    for (const source of [
      `let q = 'DELETE FROM "Purchase"';\n${repeat("q = q + ' AND active';")}\ntx.execute(sql.raw(q));`,
      `let x = '"Purchase"';\n${repeat("x = x;")}\ntx.execute(sql\`DELETE FROM \${x}\`);`,
      `let a = '"Purchase"';\nlet b = '"Other"';\n${repeat("a = b;\nb = a;")}\ntx.execute(sql\`DELETE FROM \${a}\`);`,
      `let edge = "Purchase.vendorId";\n${repeat("edge = edge;")}\nrepointEdge(tx, "vendor", edge, ids);`,
      `let run = insertAndReturn;\n${repeat("run = run;")}\nrun(tx, purchase, row);`,
      `let t = purchase;\n${repeat("t = c ? t : t.table;")}\ntx.delete(t);`,
    ])
      expect(writesIn(source)[0]?.tables).toEqual(["Purchase"]);
    const unwrap = Array.from(
      { length: 24 },
      (_, index) => `if (cur.f${index}) cur = cur.f${index};`,
    ).join("\n");
    const source = (first: string, use: string) =>
      `tx.select().from(purchase);\nlet cur = ${first};\n${unwrap}\n${use}`;
    for (const use of ["seen.delete(cur);", "log(`update ${cur}`);"])
      expect(writesIn(source("payload", use))).toEqual([]);
    expect(
      writesIn(
        "let t = { a: { b: purchase } };\nt = t.a;\nt = t.b;\ntx.delete(t);",
      )[0]?.tables,
    ).toEqual(["Purchase"]);
    expect(performance.now() - start).toBeLessThan(5000);
  });

  it("allows the owners' guarded entry points", () => {
    for (const source of [
      'createPurchaseEventRecord(tx, "purchase", { vendorId }, actor);',
      "insertPurchaseWithIdentity(tx, { vendorId });",
      "updatePurchaseRowWithOrderIdentity(tx, id, { orderId }, before);",
    ])
      expect(writesIn(source)).toEqual([]);
  });

  it("inspects every chained .set() call on Drizzle updates", () => {
    expect(
      writesIn(
        'tx.update(purchase).set({ notes: "ok" }).set({ vendorId: next });',
      )[0]?.tables,
    ).toEqual(["Purchase"]);
    expect(
      writesIn(
        'tx.update(purchase).set({ notes: "ok" }).set({ displayLabel: "ok" });',
      ),
    ).toEqual([]);
  });

  it("calls no retired shipment_* SQL function", () => {
    const root = resolve(WEB_ROOT, "../..");
    const retired =
      /\bshipment_(?:event_day|carrier_key|tracking_key|tracking_refs|identity_window|identity_candidates|identity_lock|identity_check|tracking_key_sync_trigger)\s*\(/u;
    const files = globSync(
      "{apps,packages,tools}/**/*.{ts,tsx,mts,cts,js,mjs,cjs,sql}",
      {
        cwd: root,
        exclude: [
          "**/{node_modules,.next,dist,build,.build,coverage,target}/**",
          "apps/web/drizzle/**",
          "**/*.{test,spec,fixtures,live-eval,d}.*",
        ],
      },
    );
    expect(files.length).toBeGreaterThan(runtimeWebFiles().length);
    expect(
      files.filter((file) => {
        const source = readFileSync(join(root, file), "utf8");
        return (
          retired.test(source) &&
          source
            .split("\n")
            .some(
              (line) =>
                retired.test(line.replaceAll(/\/\*.*?\*\//gu, "")) &&
                !/^\s*(?:\*|\/\/|--)/u.test(line),
            )
        );
      }),
    ).toEqual([]);
  }, 60_000);
});
