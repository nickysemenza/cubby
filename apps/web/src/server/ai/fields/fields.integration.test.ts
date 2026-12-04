/**
 * The `fields` scope's dangerous rules on a real authored entity (ADR 0028,
 * ADR 0029 sections 1 and 2): Cubby fills an open field from its Answer,
 * never asks about or overwrites a person's value, and never reapplies a
 * value a person ruled out.
 */
import { readFile } from "node:fs/promises";

import {
  parseEntityId,
  parseShortcodeFor,
  type ProjectId,
} from "@cubby/schemas/identifiers";
import { FIELDS_SCOPE } from "@cubby/schemas/kernel/capability";
import { fromAny, fromPartial } from "@total-typescript/shoehorn";
import { and, asc, eq, getTableName, inArray, sql } from "drizzle-orm";
import { createRepoEntity } from "tooling/factories/repo";
import { seedFieldSuggestion } from "tooling/shared-suggestion-fixtures";
import { withTestDb } from "tooling/test-setup";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { FIELD_SUGGESTION_FEATURE } from "~/server/ai/policy/features";
import { decideField } from "~/server/ai/policy/field-rules";
import { setCfEnv } from "~/server/cf-env";
import { getDb } from "~/server/db/helpers/core";
import {
  decision,
  factKey,
  scopeDep,
  scopeDirty,
} from "~/server/db/kernel-schema";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  auditLog,
  product,
  productCategory,
  project,
  vendor,
} from "~/server/db/schema";
import { bookingVendors } from "~/server/domains/financial-transaction/repo/purchase-event-records";
import { kernelCtx } from "~/server/domains/run/service/suggestion-sweep.fixtures";
import { executeEntity } from "~/server/entity-kernel/execute";
import {
  embeddingKernelModule,
  queryEmbeddingAsk,
} from "~/server/generic/embedding/module";
import { embedFixtures } from "~/server/generic/embedding/repo/embedding-drain.fixtures";
import { getSemanticEmbeddingConfig } from "~/server/generic/embedding/service/semantic/config";
import {
  createInMemoryVectorizeIndex,
  productionVectorStore,
} from "~/server/generic/embedding/service/semantic/vector-store";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";
import { readFieldSuggestions } from "~/server/generic/suggestions/repo/field-gaps";
import { reviewSuggestion } from "~/server/generic/suggestions/repo/review";
import {
  createKernel,
  decide,
  defineAsk,
  defineModule,
  defineReconciler,
  emitWrites,
  loadMachineryRows,
  reconcileNow,
  startPass,
  withAsk,
} from "~/server/kernel/api";
import { computeBatch } from "~/server/kernel/compute";
import { readPasses } from "~/server/kernel/pass.fixtures";
import type { Reads, ScopeReads } from "~/server/kernel/reads";
import { gatewayEgressEnv } from "~/server/testing/ai-gateway-egress";
import {
  createIngredientFixture,
  createProductIdentityFixture,
  makeProductInput,
} from "~/server/testing/repo.fixtures";
import { fieldsReconcilePass } from "~/server/workflows/fields-reconcile-pass";

import { fieldAsk, fieldAskInput, type FieldAskInput } from "./ask";
import { insertFieldsFixture } from "./fields.fixtures";
import { fieldsKernelModule } from "./module";
import {
  fieldsCapabilities,
  fieldsReconciler,
  loadFieldPrecedents,
} from "./reconciler";
import { applyFieldAuthorityAction } from "./repo/field-actions";
import { fieldAnswer, type FieldAnswer } from "./repo/field-answer";
import { readFieldGuess } from "./repo/field-origin";
import { fieldsPlans } from "./repo/plan";
import { readResearchBasis, recordFieldResearch } from "./research-record";

const RUN = { budgetMs: 20_000 };

describe("fields scope", () => {
  const ctx = withTestDb();
  afterEach(() => {
    setCfEnv(undefined);
    vi.unstubAllGlobals();
  });

  it("pins the outer Ask only when every prepared choice uses Workers AI", () => {
    const base = {
      entity: "project",
      recordId: crypto.randomUUID(),
      field: "kind",
      row: {},
      precedents: [],
    };
    const choice = {
      feature: FIELD_SUGGESTION_FEATURE.feature,
      promptVersion: "1",
      model: "@cf/cloudflare/clef",
      operation: "synthetic",
      input: {},
      policy: { outputRevision: "decision-choice.v1" },
    };
    expect(fieldAsk.includedRoute?.({ ...base, questions: [choice] })).toBe(
      "workers_ai",
    );
    expect(
      fieldAsk.includedRoute?.({
        ...base,
        questions: [choice, { ...choice, model: "typesafe/jev" }],
      }),
    ).toBeNull();
    expect(fieldAsk.includedRoute?.(base)).toBeNull();
  });

  /** A test kernel whose field Ask answers from `answers` by field. */
  const kernelAnswering = (
    answers: Record<
      string,
      FieldAnswer | ((input: FieldAskInput) => FieldAnswer)
    >,
  ) => {
    const ask = defineAsk({
      feature: FIELD_SUGGESTION_FEATURE.feature,
      producer: "model",
      promptVersion: FIELD_SUGGESTION_FEATURE.promptVersion,
      input: fieldAskInput,
      output: fieldAnswer,
      policy: { tier: FIELD_SUGGESTION_FEATURE.tier },
      async produce(input) {
        const answer = answers[input.field];
        return {
          output: (typeof answer === "function" ? answer(input) : answer) ?? {
            proposal: null,
            outcome: "none",
          },
        };
      },
    });
    const kernel = createKernel([
      defineModule({
        name: "fields",
        asks: [ask],
        passes: [fieldsReconcilePass],
        reconcilers: [fieldsReconciler(ask)],
        machinery: fieldsCapabilities(),
      }),
    ]);
    return { kernel };
  };
  const stored = async (id: ProjectId) =>
    (
      await getDb(ctx.db)
        .select({ kind: project.kind, emoji: project.emoji })
        .from(project)
        .where(eq(project.id, id))
    )[0]!;

  it("settles a stored-answer refresh when field candidates are incomplete", async () => {
    const record = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic unresolved tool",
    });
    const scope = { kind: FIELDS_SCOPE, key: `product:${record.id}` };
    const fields = fieldsReconciler();
    const reconciler = {
      ...fields,
      async load(reads: Reads, keys: readonly string[]) {
        const inputs = await fields.load(reads, keys);
        for (const input of inputs.values())
          input.preparations = new Map([
            [
              "brandId",
              { questions: [], queryEmbeddings: [], incomplete: true },
            ],
          ]);
        return inputs;
      },
    };
    const { registry } = createKernel([
      defineModule({ ...fieldsKernelModule, reconcilers: [reconciler] }),
      embeddingKernelModule,
    ]);
    const read = (storedAnswersOnly: ReadonlySet<string>) =>
      computeBatch(repositoryQueries(ctx.db), registry, reconciler, [scope], {
        db: ctx.db,
        locked: false,
        hideBaseline: false,
        visit: { followups: new Set(), storedAnswersOnly },
      });
    expect((await read(new Set()))[0]?.error).toMatchObject({
      message: "The field's semantic search candidates are not ready",
    });
    expect((await read(new Set([scope.key])))[0]).toMatchObject({
      error: null,
      missing: [],
    });
  });

  it("keeps a conflicting automatic brand visible and publishes unrelated fields", async () => {
    const brand = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic collision brand",
    });
    const first = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic duplicate tool",
      brandId: brand.id,
    });
    const second = await insertFieldsFixture(ctx.db, "product", {
      name: first.name,
    });
    // Existing rows have no membership for a newly declared read index.
    await getDb(ctx.db)
      .delete(factKey)
      .where(
        and(
          eq(factKey.factKind, "index:Product"),
          eq(factKey.factId, first.id),
        ),
      );
    const migration = await readFile(
      new URL(
        "../../../../drizzle/20261129031331_field_identity_peers/migration.sql",
        import.meta.url,
      ),
      "utf8",
    );
    await getDb(ctx.db).transaction(async (tx) => {
      for (const statement of migration.split("--> statement-breakpoint"))
        await tx.execute(sql.raw(statement));
    });
    const [category] = await getDb(ctx.db)
      .select()
      .from(productCategory)
      .limit(1);
    expect(category).toBeDefined();
    const pick = (value: string): FieldAnswer => ({
      proposal: { value, label: null, confidence: 0.99, runnerUp: null },
      outcome: "pick",
    });
    let brandAnswers = 0;
    const { kernel } = kernelAnswering({
      brandId: (input) => {
        if (input.recordId === second.id) brandAnswers++;
        return pick(brand.id);
      },
      categoryId: pick(category!.id),
    });
    const scope = { kind: FIELDS_SCOPE, key: `product:${second.id}` };
    await kernel.reconcileNow(ctx.db, [scope]);
    const [prepared] = await computeBatch(
      repositoryQueries(ctx.db),
      kernel.registry,
      kernel.registry.reconcilers.get(FIELDS_SCOPE)!,
      [scope],
      { db: ctx.db, locked: false, hideBaseline: false },
    );
    for (const missing of prepared!.missing)
      await kernel.withAsk(ctx.db, missing.kind, missing.envelope.input, {
        scopes: [scope],
      });
    await getDb(ctx.db)
      .update(scopeDirty)
      .set({ conflicts: 3 })
      .where(eq(scopeDirty.scopeKey, scope.key));
    await kernel.run(ctx.db, RUN);
    const [saved] = await getDb(ctx.db)
      .select()
      .from(product)
      .where(eq(product.id, second.id));
    expect(saved).toMatchObject({ brandId: null, categoryId: category!.id });
    const report = await kernel.machinery(ctx.db, ctx.actor, {
      entity: "product",
      id: second.id,
    });
    expect(JSON.stringify(report)).toContain("Review a possible duplicate");
    const pending = await getDb(ctx.db)
      .select()
      .from(scopeDirty)
      .where(eq(scopeDirty.scopeKey, scope.key));
    expect(pending.every((row) => row.attempts === 0)).toBe(true);

    // A peer identity edit releases the existing Answer without another model call.
    await executeEntity(kernelCtx(ctx), {
      action: "update",
      entity: "product",
      id: first.shortcode,
      data: { name: "Synthetic renamed duplicate tool" },
    });
    expect(
      (
        await getDb(ctx.db)
          .select()
          .from(scopeDirty)
          .where(eq(scopeDirty.scopeKey, scope.key))
      ).length,
    ).toBe(1);
    await kernel.reconcileNow(ctx.db, [scope]);
    expect(
      (
        await getDb(ctx.db)
          .select()
          .from(product)
          .where(eq(product.id, second.id))
      )[0]?.brandId,
    ).toBe(brand.id);
    expect(brandAnswers).toBe(1);

    const siblings = await Promise.all(
      [0, 1].map(() =>
        insertFieldsFixture(ctx.db, "product", {
          name: "Synthetic simultaneous brand fill",
        }),
      ),
    );
    const siblingScopes = siblings.map((row) => ({
      kind: FIELDS_SCOPE,
      key: `product:${row.id}`,
    }));
    await kernel.reconcileNow(ctx.db, siblingScopes);
    await kernel.run(ctx.db, RUN);
    await kernel.reconcileNow(ctx.db, siblingScopes);
    const together = await getDb(ctx.db)
      .select()
      .from(product)
      .where(
        inArray(
          product.id,
          siblings.map((row) => row.id),
        ),
      );
    expect(together.filter((row) => row.brandId === brand.id)).toHaveLength(1);
    expect(together.every((row) => row.categoryId === category!.id)).toBe(true);
    expect(
      (
        await getDb(ctx.db)
          .select()
          .from(scopeDirty)
          .where(
            inArray(
              scopeDirty.scopeKey,
              siblingScopes.map((row) => row.key),
            ),
          )
      ).every((row) => row.attempts === 0),
    ).toBe(true);
  });

  it("keeps precedent authority, corrected priority and stable ordering with tracked rows", async () => {
    const sources: {
      index?: string;
      values?: readonly string[];
      table?: string;
    }[] = [];
    const shown: string[] = [];
    const scoped = fromAny<ScopeReads, object>({
      prepare: (async (tables, read) => {
        sources.push(
          ...tables.map((source) =>
            "index" in source
              ? { index: source.index.name, values: source.values }
              : {
                  table: getTableName(
                    "table" in source ? source.table : source,
                  ),
                },
          ),
        );
        return read(ctx.db);
      }) satisfies ScopeReads["prepare"],
      rows: async (_table: unknown, ids: readonly string[]) => {
        shown.push(...ids);
        const found = ids.length
          ? await getDb(ctx.db)
              .select()
              .from(product)
              .where(
                inArray(
                  product.id,
                  ids.map((id) => parseEntityId("product", id)),
                ),
              )
          : [];
        return new Map(found.map((row) => [row.id, row]));
      },
    });
    const reads = fromPartial<Reads>({ for: () => scoped });
    const brand = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic precedent brand",
    });
    const subject = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic subject",
      brandId: brand.id,
    });
    const items = [];
    for (let i = 0; i < 4; i++) {
      const row = await insertFieldsFixture(ctx.db, "product", {
        name: `Synthetic precedent ${i}`,
        brandId: brand.id,
        tags: [`tag-${i}`],
      });
      items.push(row);
      if (i < 3)
        await decide(ctx.db, ctx.actor, [
          {
            channel: "assignment",
            kind: "set",
            subject: `product:${row.id}`,
            field: "tags",
            value: row.tags,
          },
        ]);
      if (i === 3)
        await decide(ctx.db, ctx.actor, [
          {
            channel: "assignment",
            kind: "release",
            subject: `product:${row.id}`,
            field: "tags",
          },
        ]);
      if (i === 1)
        await decide(ctx.db, ctx.actor, [
          {
            channel: "veto",
            kind: "veto",
            subject: `product:${row.id}`,
            field: "tags",
            value: ["wrong"],
          },
        ]);
    }
    const [ordinary, corrected, other] = items;
    if (!ordinary || !corrected || !other)
      throw new Error("Synthetic precedents missing");
    const declared = fieldsPlans().get("product");
    if (!declared) throw new Error("Product field plan missing");
    // A prune target declares no parents; give the array field one here to
    // exercise precedent loading on rows this fixture can build.
    expect(
      declared.fields.find((field) => field.key === "tags")?.parents,
    ).toEqual([]);
    const plan = {
      ...declared,
      fields: declared.fields.map((field) =>
        field.key === "tags" ? { ...field, parents: ["brandId"] } : field,
      ),
    };
    const result = await loadFieldPrecedents(reads, plan, [
      { key: "subject", row: subject },
    ]);
    const assignments = await getDb(ctx.db)
      .select({ subject: decision.subject, at: decision.at })
      .from(decision)
      .where(
        and(
          eq(decision.channel, "assignment"),
          eq(decision.slot, "tags"),
          inArray(decision.subject, [
            `product:${ordinary.id}`,
            `product:${other.id}`,
          ]),
        ),
      )
      .orderBy(asc(decision.at));
    const heldAt = new Map(
      assignments.map(({ subject, at }) => [subject, at.getTime()]),
    );
    const ordered = [ordinary, other].sort(
      (a, b) =>
        (heldAt.get(`product:${b.id}`) ?? 0) -
          (heldAt.get(`product:${a.id}`) ?? 0) || a.id.localeCompare(b.id),
    );
    expect(result.get("tags")?.get(subject.id)).toEqual([
      { label: corrected.name, value: corrected.tags, corrected: true },
      ...ordered.map((row) => ({
        label: row.name,
        value: row.tags,
        corrected: false,
      })),
    ]);
    // A precedent depends on assignments on the same field and parent value.
    expect(sources).toEqual([
      {
        index: "decision.fieldAssignment",
        values: expect.arrayContaining([
          JSON.stringify(["product", "tags", "brandId", brand.id]),
        ]),
      },
    ]);
    expect(new Set(shown)).toEqual(
      new Set([ordinary.id, corrected.id, other.id]),
    );
    await decide(ctx.db, ctx.actor, [
      {
        channel: "assignment",
        kind: "release",
        subject: `product:${other.id}`,
        field: "tags",
      },
    ]);
    await getDb(ctx.db)
      .update(product)
      .set({ deletedAt: new Date() })
      .where(eq(product.id, ordinary.id));
    expect(
      (
        await loadFieldPrecedents(reads, plan, [
          { key: "subject", row: subject },
        ])
      )
        .get("tags")
        ?.get(subject.id),
    ).toEqual([
      { label: corrected.name, value: corrected.tags, corrected: true },
    ]);
    for (const actualPlan of fieldsPlans().values()) {
      const empty = await loadFieldPrecedents(reads, actualPlan, [
        { key: "subject", row: { id: crypto.randomUUID() } },
      ]);
      expect(
        [...empty.values()].flatMap((bySubject) =>
          [...bySubject.values()].flat(),
        ),
      ).toEqual([]);
    }
  });

  it("keeps an uncertain field guess out of member work", async () => {
    const project = await createRepoEntity(ctx, "project", {
      name: "Synthetic repair",
      kind: "household",
    });
    const { kernel } = kernelAnswering({
      emoji: {
        proposal: { value: "🛠️", label: null, confidence: 0.7, runnerUp: null },
        outcome: "pick",
      },
    });
    const scope = { kind: FIELDS_SCOPE, key: `project:${project.entityId}` };
    await kernel.reconcileNow(ctx.db, [scope]);
    await kernel.run(ctx.db, RUN);
    const [result] = await kernel.reconcileNow(ctx.db, [scope]);
    expect(result?.error).toBeUndefined();
    expect(result?.gaps).not.toContainEqual(
      expect.objectContaining({ input: "Review Emoji" }),
    );
    expect((await stored(project.entityId)).emoji).toBeNull();
    expect(
      await readFieldGuess(ctx.db, "project", project.entityId, "emoji"),
    ).toMatchObject({ value: "🛠️", confidence: 0.7 });
  });

  it("receipts a sourced automatic fill once and honors its ordinary correction", async () => {
    await insertWithShortcode(ctx.db, "ledgerParty", {
      kind: "member",
      name: "Synthetic researcher",
      userId: ctx.actor.userId,
    });
    const created = await createRepoEntity(ctx, "project", {
      name: "Synthetic garden repair",
      kind: "household",
    });
    const field = {
      entity: "project",
      id: created.output.id,
      field: "emoji",
    } as const;
    const { basis } = await readResearchBasis(ctx.db, field);
    const scope = { kind: FIELDS_SCOPE, key: `project:${created.entityId}` };
    await recordFieldResearch(
      ctx.db,
      ctx.actor,
      {
        ...field,
        basis,
        value: "🛠️",
        confidence: 0.99,
        sources: [
          { note: "The synthetic project brief uses the repair symbol" },
        ],
        model: "synthetic-field-research",
      },
      async () => {},
    );
    const receipts = () =>
      getDb(ctx.db)
        .select()
        .from(auditLog)
        .where(
          and(
            eq(auditLog.entityId, created.entityId),
            sql`${auditLog.provenance}->>'rule' = 'supported-field-fill'`,
          ),
        );
    await reconcileNow(ctx.db, [scope]);
    expect((await stored(created.entityId)).emoji).toBe("🛠️");
    await reconcileNow(ctx.db, [scope]);
    expect(await receipts()).toHaveLength(1);
    await getDb(ctx.db).execute(sql`
      INSERT INTO "ScopeDirty" ("scopeKind", "scopeKey", lane, reason, attempts, "availableAt")
      VALUES (${scope.kind}, ${scope.key}, ${"catalog"}, 'synthetic exhaustion', 5, now() + interval '1 hour')
      ON CONFLICT ("scopeKind", "scopeKey") DO UPDATE SET attempts = 5, "availableAt" = excluded."availableAt"
    `);
    await applyFieldAuthorityAction(ctx.db, ctx.actor, {
      ...field,
      action: "clear",
    });
    expect((await stored(created.entityId)).emoji).toBeNull();
    expect(await receipts()).toHaveLength(1);
  });

  it("fills an open field, keeps a person's value, and never reapplies a ruled-out value", async () => {
    const created = await createRepoEntity(ctx, "project", {
      name: "Synthetic shed roof repair",
      kind: "household",
    });
    const id = created.entityId;
    const { kernel } = kernelAnswering({
      emoji: {
        proposal: {
          value: "🛠️",
          label: null,
          confidence: 0.95,
          runnerUp: null,
        },
        outcome: "pick",
      },
      kind: {
        proposal: {
          value: "renovation",
          label: null,
          confidence: 0.99,
          runnerUp: null,
        },
        outcome: "pick",
      },
    });
    await startPass(ctx.db, fieldsReconcilePass, {
      key: "synthetic.field-request",
      cursor: { key: `project:${id}`, runId: null },
    });
    await kernel.run(ctx.db, RUN);
    expect(
      (await readPasses(ctx.db, { name: "fields.reconcile" }))[0],
    ).toMatchObject({ doneAt: expect.any(Date), lastError: null });
    // The creator set the kind: a person holds it, so Cubby's confident
    // answer never replaces it.
    expect(await stored(id)).toEqual({ kind: "household", emoji: "🛠️" });

    await applyFieldAuthorityAction(ctx.db, ctx.actor, {
      entity: "project",
      id: created.output.id,
      field: "emoji",
      action: "clear",
    });
    expect((await stored(id)).emoji).toBeNull();
    await kernel.reconcileNow(ctx.db, [
      { kind: FIELDS_SCOPE, key: `project:${id}` },
    ]);
    await kernel.run(ctx.db, RUN);
    expect((await stored(id)).emoji).toBeNull();

    // A member's edit is an assignment the scope applies; Cubby never revises it.
    await executeEntity(kernelCtx(ctx), {
      action: "update",
      entity: "project",
      id: created.output.id,
      data: { kind: "garden" },
    });
    await kernel.run(ctx.db, RUN);
    expect((await stored(id)).kind).toBe("garden");

    const q = repositoryQueries(ctx.db);
    const [category] = await q
      .select({ id: productCategory.id })
      .from(productCategory)
      .where(eq(productCategory.feature, "food"));
    expect(category).toBeTruthy();
    const brand = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic pantry brand",
    });
    const ingredient = await createIngredientFixture(
      ctx.db,
      { name: "Synthetic carrot ingredient" },
      ctx.actor,
    );
    const item = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic loose carrots" }),
      ctx.actor,
    );
    const pick = (value: string): FieldAnswer => ({
      proposal: { value, label: null, confidence: 0.99, runnerUp: null },
      outcome: "pick",
    });
    const vectorIndex = createInMemoryVectorizeIndex();
    setCfEnv(
      fromPartial<Env>({
        ...gatewayEgressEnv("synthetic-gateway-token"),
        VECTORIZE: vectorIndex,
      }),
    );
    const transport = vi.fn(() => {
      throw new Error("Synthetic providers must answer this journey");
    });
    vi.stubGlobal("fetch", transport);
    const dependentKernel = createKernel([
      fieldsKernelModule,
      embeddingKernelModule,
    ]);
    const scope = { kind: FIELDS_SCOPE, key: `product:${item.entityId}` };
    const prepare = async () => {
      const [computed] = await computeBatch(
        q,
        dependentKernel.registry,
        dependentKernel.registry.reconcilers.get(FIELDS_SCOPE)!,
        [scope],
        { db: ctx.db, locked: false, hideBaseline: true },
      );
      expect(computed!.error).toBeNull();
      return computed!;
    };
    const answerFields = async (ready: boolean) => {
      const computed = await prepare();
      for (const missing of computed.missing) {
        if (missing.kind.feature !== fieldAsk.feature) continue;
        const input = fieldAskInput.parse(missing.envelope.input);
        const value =
          input.field === "categoryId"
            ? category!.id
            : input.field === "brandId"
              ? brand.entityId
              : ready && input.field === "ingredientId"
                ? ingredient.entityId
                : null;
        await withAsk(
          ctx.db,
          {
            ...fieldAsk,
            admit: async () => {},
            produce: async () => ({
              output: value
                ? pick(value)
                : { proposal: null, outcome: "no_candidates" },
            }),
          },
          input,
          { record: { entity: "product", id: item.entityId } },
        );
      }
    };
    await answerFields(false);
    await dependentKernel.reconcileNow(ctx.db, [scope]);
    const cold = await prepare();
    expect(
      cold.missing.filter(
        (entry) => entry.kind.feature === queryEmbeddingAsk.feature,
      ),
    ).toHaveLength(1);
    expect(
      cold.missing.filter(
        (entry) =>
          entry.kind.feature === fieldAsk.feature &&
          fieldAskInput.parse(entry.envelope.input).field === "ingredientId",
      ),
    ).toHaveLength(0);
    const query = queryEmbeddingAsk.input.parse(
      cold.missing.find(
        (entry) => entry.kind.feature === queryEmbeddingAsk.feature,
      )!.envelope.input,
    );
    const config = getSemanticEmbeddingConfig();
    const vector = Array.from({ length: config.dimensions }, (_, index) =>
      index === 0 ? 1 : 0,
    );
    await withAsk(
      ctx.db,
      {
        ...queryEmbeddingAsk,
        produce: async () => ({ output: vector, model: config.model }),
      },
      query,
    );
    await embedFixtures(
      ctx.db,
      [{ entityKind: "ingredient", entityId: ingredient.entityId }],
      {
        configured: () => true,
        config: getSemanticEmbeddingConfig,
        vectorStore: productionVectorStore,
        embed: async (texts) => texts.map(() => vector),
      },
    );
    const warm = await prepare();
    const ingredientRequest = warm.missing.find(
      (entry) =>
        entry.kind.feature === fieldAsk.feature &&
        fieldAskInput.parse(entry.envelope.input).field === "ingredientId",
    );
    expect(
      fieldAskInput.parse(ingredientRequest!.envelope.input).questions?.length,
    ).toBeGreaterThan(0);
    await answerFields(true);
    await dependentKernel.reconcileNow(ctx.db, [scope]);
    expect(
      await getDb(ctx.db)
        .select({
          categoryId: product.categoryId,
          ingredientId: product.ingredientId,
          brandId: product.brandId,
        })
        .from(product)
        .where(eq(product.id, item.entityId)),
    ).toEqual([
      {
        categoryId: category!.id,
        ingredientId: ingredient.entityId,
        brandId: brand.entityId,
      },
    ]);
    expect(transport).not.toHaveBeenCalled();
  });
  it("dirties only the field scopes whose question shows a written column", async () => {
    setCfEnv(
      fromPartial<Env>({
        ...gatewayEgressEnv("synthetic-gateway-token"),
        VECTORIZE: createInMemoryVectorizeIndex(),
      }),
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(() => {
        throw new Error("Preparation makes no provider call");
      }),
    );
    const brand = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Orchard Tools",
    });
    const sellers = await Promise.all(
      ["Synthetic Seed Depot", "Synthetic Hardware Barn"].map((name) =>
        createRepoEntity(ctx, "vendor", { name }),
      ),
    );
    const task = await createRepoEntity(ctx, "task", {
      name: "Synthetic sharpen the pruners",
      trade: "other",
    });
    const items = await Promise.all(
      Array.from({ length: 12 }, (_, index) =>
        createProductIdentityFixture(
          ctx.db,
          makeProductInput({
            name: `Synthetic Orchard Tools pruner ${index}${index === 0 ? " GossamerZebu" : ""}`,
          }),
          ctx.actor,
        ),
      ),
    );
    const scopes = [
      ...items.map((item) => `product:${item.entityId}`),
      ...[brand, ...sellers].map((vendor) => `vendor:${vendor.entityId}`),
      `task:${task.entityId}`,
    ].map((key) => ({ kind: FIELDS_SCOPE, key }));
    const q = repositoryQueries(ctx.db);
    const kernel = createKernel([fieldsKernelModule, embeddingKernelModule]);
    const questions = async () =>
      (
        await computeBatch(
          q,
          kernel.registry,
          kernel.registry.reconcilers.get(FIELDS_SCOPE)!,
          scopes,
          { db: ctx.db, locked: false, hideBaseline: true },
        )
      )
        .flatMap((computed) =>
          computed.missing.map((entry) => entry.envelope.input),
        )
        .filter(
          (input) =>
            z.object({ recordId: z.string() }).safeParse(input).data
              ?.recordId !== brand.entityId,
        );
    await kernel.reconcileNow(ctx.db, scopes);
    const before = await questions();
    const dirtiedBy = async (write: () => Promise<object | number>) => {
      await q.delete(scopeDirty);
      await write();
      return (
        await q
          .select({ key: scopeDirty.scopeKey })
          .from(scopeDirty)
          .where(eq(scopeDirty.scopeKind, FIELDS_SCOPE))
      )
        .map(({ key }) => key)
        .sort();
    };
    const legacy = ["column:Vendor:name", "table:Vendor"];
    const stamped = scopes[0]!;
    const legacyDependencies = legacy.map((key) => ({
      scopeKind: stamped.kind,
      scopeKey: stamped.key,
      key,
    }));
    await q.insert(scopeDep).values(legacyDependencies);
    expect(
      await dirtiedBy(() => kernel.raiseKeys(q, legacy, "write:Vendor")),
    ).toEqual([]);
    await kernel.reconcileNow(ctx.db, [stamped]);
    expect(
      await q
        .select()
        .from(scopeDep)
        .where(
          and(
            eq(scopeDep.scopeKind, stamped.kind),
            eq(scopeDep.scopeKey, stamped.key),
            inArray(scopeDep.key, legacy),
          ),
        ),
    ).toEqual([]);

    // The keys a research answer's kernel-applied column write raises.
    const researched = await dirtiedBy(() =>
      emitWrites(ctx.db, {
        table: vendor,
        entity: "vendor",
        ids: [brand.entityId],
        columns: ["itemizationExpectation", "updatedAt"],
      }),
    );
    const noted = await dirtiedBy(() =>
      executeEntity(kernelCtx(ctx), {
        action: "update",
        entity: "vendor",
        id: brand.output.id,
        data: { notes: "Synthetic research note" },
      }),
    );
    // Another record's write leaves every other record's question unchanged.
    expect(await questions()).toEqual(before);
    const productNoted = await dirtiedBy(() =>
      executeEntity(kernelCtx(ctx), {
        action: "update",
        entity: "product",
        id: items[0]!.id,
        data: { notes: "a".repeat(499) + "🍎 synthetic tail" },
      }),
    );
    const branded = await dirtiedBy(() =>
      emitWrites(ctx.db, {
        table: product,
        entity: "product",
        ids: [items[1]!.entityId],
        columns: ["brandId", "updatedAt"],
      }),
    );
    expect(researched).toEqual([`vendor:${brand.entityId}`]);
    expect(noted).toEqual([`vendor:${brand.entityId}`]);
    expect(productNoted).toEqual([`product:${items[0]!.entityId}`]);
    expect(branded).toEqual([`product:${items[1]!.entityId}`]);

    for (const aliases of [["GossamerZebu"], []]) {
      const aliasScopes = await dirtiedBy(() =>
        executeEntity(kernelCtx(ctx), {
          action: "update",
          entity: "vendor",
          id: sellers[0]!.output.id,
          data: { aliases },
        }),
      );
      expect(aliasScopes).toEqual([
        `product:${items[0]!.entityId}`,
        `vendor:${sellers[0]!.entityId}`,
      ]);
    }

    // A person's value on a sibling sharing a parent is a precedent: setting
    // it reruns the siblings, whose questions then show it.
    const [held, sibling] = [items[2]!, items[3]!];
    for (const item of [held, sibling])
      await executeEntity(kernelCtx(ctx), {
        action: "update",
        entity: "product",
        id: item.id,
        data: { brandId: brand.output.id },
      });
    await kernel.reconcileNow(ctx.db, scopes);
    const created = await dirtiedBy(() =>
      createRepoEntity(ctx, "vendor", { name: "Synthetic Lantern Foundry" }),
    );
    expect(created.filter((key) => key.startsWith("product:"))).toEqual([]);
    const booking = defineReconciler<string>({
      scope: "fixture.bookingVendor",
      lane: "money",
      version: 1,
      reads: [],
      writes: [bookingVendors],
      load: async (_reads, keys) => new Map(keys.map((key) => [key, key])),
      reconcile(_key, c) {
        c.record(bookingVendors, "synthetic-alias-stand", {
          name: "Synthetic Alias Stand",
          aliases: ["GossamerZebu"],
        });
        return c.done();
      },
    });
    const bookingKernel = createKernel([
      fieldsKernelModule,
      embeddingKernelModule,
      defineModule({ name: "bookingVendor", reconcilers: [booking] }),
    ]);
    const withAliases = await dirtiedBy(() =>
      bookingKernel.reconcileNow(ctx.db, [
        { kind: booking.scope, key: "synthetic-booking" },
      ]),
    );
    expect(withAliases.filter((key) => key.startsWith("product:"))).toEqual([]);
    expect(
      await q
        .select({ aliases: vendor.aliases })
        .from(vendor)
        .where(eq(vendor.name, "Synthetic Alias Stand")),
    ).toEqual([{ aliases: ["GossamerZebu"] }]);
    const selectedNoted = await dirtiedBy(() =>
      executeEntity(kernelCtx(ctx), {
        action: "update",
        entity: "vendor",
        id: brand.output.id,
        data: { notes: "Synthetic selected Vendor research" },
      }),
    );
    expect(selectedNoted.filter((key) => key.startsWith("product:"))).toEqual(
      [],
    );
    const renamed = await dirtiedBy(() =>
      executeEntity(kernelCtx(ctx), {
        action: "update",
        entity: "vendor",
        id: brand.output.id,
        data: { name: "Synthetic Orchard Implements" },
      }),
    );
    expect(renamed.filter((key) => key.startsWith("product:"))).toEqual(
      [`product:${held.entityId}`, `product:${sibling.entityId}`].sort(),
    );
    const [category] = await q
      .select({ shortcode: productCategory.shortcode })
      .from(productCategory)
      .where(eq(productCategory.feature, "food"));
    const assigned = await dirtiedBy(() =>
      executeEntity(kernelCtx(ctx), {
        action: "update",
        entity: "product",
        id: held.id,
        data: {
          categoryId: parseShortcodeFor("productCategory", category!.shortcode),
        },
      }),
    );
    expect(assigned.filter((key) => key.startsWith("product:"))).toEqual(
      [`product:${held.entityId}`, `product:${sibling.entityId}`].sort(),
    );
    await kernel.reconcileNow(ctx.db, scopes);
    const precedents = (await questions()).flatMap((input) => {
      const parsed = fieldAskInput.safeParse(input);
      return parsed.success &&
        parsed.data.recordId === sibling.entityId &&
        parsed.data.field === "categoryId"
        ? parsed.data.precedents
        : [];
    });
    expect(precedents).toEqual([
      expect.objectContaining({
        label: "Synthetic Orchard Tools pruner 2",
        corrected: false,
      }),
    ]);
    const defaults = await createRepoEntity(ctx, "project", {
      name: "Synthetic trade defaults",
    });
    await executeEntity(kernelCtx(ctx), {
      action: "update",
      entity: "task",
      id: task.output.id,
      data: { projectId: defaults.output.id },
    });
    await kernel.reconcileNow(ctx.db, scopes);
    const inheritedTradeChange = await dirtiedBy(() =>
      executeEntity(kernelCtx(ctx), {
        action: "update",
        entity: "project",
        id: defaults.output.id,
        data: { defaultTrade: "electrical" },
      }),
    );
    expect(inheritedTradeChange).toContain(`task:${task.entityId}`);

    const donor = sellers[1]!;
    const donorProduct = items[4]!;
    await executeEntity(kernelCtx(ctx), {
      action: "update",
      entity: "product",
      id: donorProduct.id,
      data: { brandId: donor.output.id },
    });
    await kernel.reconcileNow(ctx.db, scopes);
    const merged = await dirtiedBy(() =>
      executeEntity(kernelCtx(ctx), {
        action: "merge",
        entity: "vendor",
        data: { keepId: brand.output.id, mergeIds: [donor.output.id] },
      }),
    );
    expect(merged.filter((key) => key.startsWith("product:"))).toEqual(
      [held, sibling, donorProduct]
        .map((item) => `product:${item.entityId}`)
        .sort(),
    );
  });
  it("prepares a member-held Product tag prune without making a producer call", async () => {
    const record = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic cordless tool",
      tags: ["M18"],
    });
    const other = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic work light",
      tags: ["M12"],
    });
    const kernel = createKernel([fieldsKernelModule, embeddingKernelModule]);
    await kernel.reconcileNow(ctx.db, [
      { kind: FIELDS_SCOPE, key: `product:${other.id}` },
      { kind: FIELDS_SCOPE, key: `product:${record.id}` },
    ]);
    const { ask } = await import("~/server/db/kernel-schema");
    const rows = await getDb(ctx.db)
      .select()
      .from(ask)
      .where(eq(ask.feature, FIELD_SUGGESTION_FEATURE.feature));
    const inputs = rows.map(
      (row) => z.object({ input: fieldAskInput }).parse(row.input).input,
    );
    expect(
      inputs.find(
        (input) => input.recordId === record.id && input.field === "tags",
      )?.questions,
    ).toEqual(expect.any(Array));
    expect(
      inputs
        .filter((input) => input.field === "tags")
        .map((input) => ({
          id: input.recordId,
          tags: input.row.tags,
          questions: input.questions,
        })),
    ).toEqual(
      expect.arrayContaining([
        { id: record.id, tags: ["M18"], questions: expect.any(Array) },
        { id: other.id, tags: ["M12"], questions: expect.any(Array) },
      ]),
    );
    expect(rows.every((row) => row.sentAt === null)).toBe(true);
  });

  it("dismisses a proposal on a blank field without assigning None or requiring a current value", async () => {
    const record = await createRepoEntity(ctx, "project", {
      name: "Synthetic blank field review",
      kind: "household",
    });
    const proposal = await seedFieldSuggestion(ctx.db, {
      entity: "project",
      recordId: record.entityId,
      field: "emoji",
      suggestedValue: "🪴",
      confidence: 0.7,
    });
    await expect(
      reviewSuggestion(ctx.db, kernelCtx(ctx), {
        suggestionId: proposal.id,
        operationId: "synthetic-blank-dismiss",
        verdict: "dismissed",
        intent: "history",
        expectedFingerprint: proposal.id,
      }),
    ).resolves.toMatchObject({ status: "waiting" });
    expect((await stored(record.entityId)).emoji).toBeNull();
    const { decision } = await import("~/server/db/kernel-schema");
    const decisions = await getDb(ctx.db)
      .select()
      .from(decision)
      .where(eq(decision.subject, `project:${record.entityId}`));
    expect(decisions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          channel: "veto",
          field: "emoji",
          value: "🪴",
        }),
      ]),
    );
    expect(
      decisions.filter(
        (row) => row.field === "emoji" && row.channel === "assignment",
      ),
    ).toEqual([]);
  });

  it("hides inferred empty offers and applies a member's explicit clear", async () => {
    const record = await createRepoEntity(ctx, "project", {
      name: "Synthetic empty field offer",
      kind: "household",
      emoji: "🪴",
    });
    const proposal = { value: "", label: null, confidence: 1, runnerUp: null };
    expect(
      decideField({
        apply: "review",
        current: "🪴",
        currentUndecided: false,
        fillOnly: false,
        personHolds: false,
        vetoed: [],
        replaced: [],
        proposal,
      }),
    ).toMatchObject({ kind: "keep" });
    await seedFieldSuggestion(ctx.db, {
      entity: "project",
      recordId: record.entityId,
      field: "emoji",
      suggestedValue: proposal.value,
    });
    expect(
      await readFieldSuggestions(ctx.db, {
        records: [{ entity: "project", id: record.entityId }],
      }),
    ).toEqual([]);
    expect(
      await readFieldGuess(ctx.db, "project", record.entityId, "emoji"),
    ).toBeNull();
    const capability = fieldsCapabilities().find(
      ({ entity }) => entity === "project",
    );
    if (!capability) throw new Error("Project field machinery is missing");
    expect(
      (await loadMachineryRows(ctx.db, capability, [record.entityId])).get(
        record.entityId,
      ),
    ).toMatchObject({ stage: "waiting", firstGap: "Cubby's answer" });
    const kernel = createKernel([fieldsKernelModule]);
    const review = await kernel.machinery(ctx.db, ctx.actor, {
      entity: "project",
      id: record.entityId,
    });
    expect(review.gaps.items).not.toContainEqual(
      expect.objectContaining({ input: "Review field" }),
    );
    await decide(ctx.db, ctx.actor, [
      {
        channel: "assignment",
        kind: "none",
        subject: `project:${record.entityId}`,
        field: "emoji",
        value: null,
      },
    ]);
    await kernel.reconcileNow(ctx.db, [
      { kind: FIELDS_SCOPE, key: `project:${record.entityId}` },
    ]);
    expect((await stored(record.entityId)).emoji).toBeNull();
  });

  it("keeps vetoes independent of corrections and replays only the exact field command", async () => {
    const record = await createRepoEntity(ctx, "project", {
      name: "Synthetic field review",
      kind: "household",
    });
    const first = await seedFieldSuggestion(ctx.db, {
      entity: "project",
      recordId: record.entityId,
      field: "emoji",
      suggestedValue: "🪴",
      confidence: 0.6,
    });
    const command = {
      suggestionId: first.id,
      operationId: "synthetic-field-command",
      verdict: "wrong" as const,
      intent: "apply" as const,
      expectedFingerprint: first.id,
      correction: { present: true as const, value: "🛠️" },
    };
    const receipt = await reviewSuggestion(ctx.db, kernelCtx(ctx), command);
    expect(receipt).toMatchObject({ status: "waiting" });
    await createKernel([fieldsKernelModule]).reconcileNow(ctx.db, [
      { kind: FIELDS_SCOPE, key: `project:${record.entityId}` },
    ]);
    expect((await stored(record.entityId)).emoji).toBe("🛠️");
    expect(await reviewSuggestion(ctx.db, kernelCtx(ctx), command)).toEqual(
      receipt,
    );
    await expect(
      reviewSuggestion(ctx.db, kernelCtx(ctx), {
        ...command,
        correction: { present: true, value: "🌱" },
      }),
    ).rejects.toThrow("different review");
    const { decision } = await import("~/server/db/kernel-schema");
    const rows = await getDb(ctx.db)
      .select()
      .from(decision)
      .where(eq(decision.subject, `project:${record.entityId}`));
    expect(rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ channel: "veto", value: "🪴" }),
        expect.objectContaining({ channel: "assignment", value: "🛠️" }),
      ]),
    );
  });
});
