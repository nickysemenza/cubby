import { activityIconEntity } from "@cubby/schemas/activity";
import { browserEvidenceRunInput } from "@cubby/schemas/browser-repair";
import { runRawOut as rawRunOut } from "@cubby/schemas/entity-contracts/run";
import {
  parseShortcodeFor,
  type PurchaseShortcode,
} from "@cubby/schemas/identifiers";
import { mailboxDiscoveryInput } from "@cubby/schemas/mailbox-research";
import {
  mailResearchRunInput,
  RUN_PURPOSE_LABEL,
  runDisplayStatus,
  runPurpose,
  runStatus,
  sweepRunInput,
} from "@cubby/schemas/run-fields";
import type { RunWaitingOn } from "@cubby/schemas/run-health";
import {
  runWorkSamples,
  readRunWorkPhase,
} from "@cubby/schemas/run-work-progress";
import { and, desc, eq, inArray, isNull, notInArray, sql } from "drizzle-orm";
import { z } from "zod";

import { readMailboxLabels } from "~/domains/email/server/repo/mailbox-labels";
import {
  readResearchOutcomes,
  publicResearchProductId,
} from "~/domains/product/server/repo/public-product-research";
import { runPauseHold, runWaitSql } from "~/domains/run/server/repo/run-health";
import {
  readRunRollups,
  runStalledSql,
  runNeedsAttentionSql,
} from "~/domains/run/server/repo/run-rollup";
import { SHOP_RATE_LIMIT_WAIT } from "~/domains/run/shop-rate-limit-wait";
import {
  runRepositoryReadSchema,
  runSchemaBindings,
} from "~/entity/generated/entity-schema-bindings.run.gen";
import { formatDuration } from "~/lib/format-duration";
import { aiChargedCostSql } from "~/server/ai/repo/ai-usage";
import type { Database } from "~/server/db";
import { readRunAiSummaries } from "~/server/db/computed/run-ai-summary";
import { runDisplayStatusSql } from "~/server/db/computed/run-display-status";
import { textArrayParam } from "~/server/db/helpers/array-param";
import {
  databaseForTransaction,
  isTransaction,
  unwrapDb,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { outer } from "~/server/db/helpers/related";
import {
  email as emailTable,
  ledgerParty,
  purchase as purchaseTable,
  run as runTable,
} from "~/server/db/schema";
import { aiUsage } from "~/server/db/schema";
import { defineRepository } from "~/server/entity-kernel/repo/repository";
import { createEntityReader } from "~/server/entity-kernel/repo/repository";
import { parseInput } from "~/server/errors/parse-input";
import { listReadValue } from "~/server/generic/list/repo/field-compiler";
import { listScaffold } from "~/server/generic/list/repo/list";
import { runCostLabel } from "~/server/generic/list/repo/list-display-labels";
import {
  selectedListProjection,
  type ListReadOptions,
} from "~/server/generic/list/repo/list-projection";
import { lookupEntityReferences } from "~/server/generic/shortcode/repo/shortcode-resolver";

import {
  runOpenItems,
  runOutcomeLine,
  runPhraseInputKinds,
  runProgressMeter,
  runStateReason,
  runTitle,
  runWhatLine,
  runWhyLine,
  type RunPhraseContext,
} from "../run-phrases";
import { readRunCommands } from "./run-commands";
import { readRunStepsForRuns } from "./run-step";
import {
  emptyMailRunOutcomeCounts,
  readMailRunOutcomeCounts,
} from "./run-target";
import {
  readRunStepWorkProgress,
  usesPhotoLifecycle,
  usesStepWorkProgress,
} from "./work-progress";

/**
 * The manifest read side of an import run. Writes stay in
 * `run/repo/run-control.ts`; this file only projects the row.
 */
// The display status the phrases read, selected beside any projection.
const DISPLAY_STATUS_INPUT = "displayStatusInput";
type RunRow = Omit<
  typeof runTable.$inferSelect,
  "progressHistory" | "progressEventIds"
> & {
  readonly [DISPLAY_STATUS_INPUT]?: unknown;
};
// includes-deleted: immutable Run history retains account, actor and lineage identities.
const runRead = {
  media: true,
  references: {
    vendorAccountId: {
      kind: "lookup",
      missing: "null",
      includeDeleted: true,
    },
  },
  bindings: (bind) => {
    const vendors = bind.batch(({ db, rows }) =>
      lookupEntityReferences(
        db,
        "vendor",
        rows.map((row) => row.vendorId),
        { includeDeleted: true },
      ),
    );
    const parties = bind.batch(({ db, rows }) =>
      lookupEntityReferences(
        db,
        "ledgerParty",
        rows.map((row) => row.ledgerPartyId),
        { includeDeleted: true },
      ),
    );
    const targetPurchases = bind.batch(async ({ db, rows }) => {
      const targetUuidByRun = new Map<string, string>();
      const targetCodeByRun = new Map<string, string>();
      const fallbackRunIds: string[] = [];

      for (const row of rows) {
        const input =
          typeof row.input === "object" && row.input !== null
            ? (row.input as Record<string, unknown>)
            : null;
        const directId =
          typeof input?.purchaseId === "string" ? input.purchaseId : null;
        const directCode =
          typeof input?.purchaseShortcode === "string"
            ? input.purchaseShortcode
            : null;
        const targets = Array.isArray(input?.targets)
          ? (input.targets as Array<{ purchaseId?: unknown }>)
          : null;
        const singleTargetId =
          targets?.length === 1 && typeof targets[0]?.purchaseId === "string"
            ? targets[0].purchaseId
            : null;
        const focusCodes = Array.isArray(input?.focusPurchaseShortcodes)
          ? (input.focusPurchaseShortcodes as unknown[])
          : null;
        const singleFocusCode =
          focusCodes?.length === 1 && typeof focusCodes[0] === "string"
            ? focusCodes[0]
            : null;

        if (directId) {
          targetUuidByRun.set(row.id, directId);
        } else if (singleTargetId) {
          targetUuidByRun.set(row.id, singleTargetId);
        } else if (directCode) {
          targetCodeByRun.set(row.id, directCode);
        } else if (singleFocusCode) {
          targetCodeByRun.set(row.id, singleFocusCode);
        } else {
          fallbackRunIds.push(row.id);
        }
      }

      if (fallbackRunIds.length > 0) {
        const linked = await unwrapDb(db)
          .select({ id: purchaseTable.id, runId: purchaseTable.runId })
          .from(purchaseTable)
          .where(
            and(
              inArray(purchaseTable.runId, fallbackRunIds),
              notDeleted(purchaseTable),
            ),
          );
        const byRun = new Map<string, string[]>();
        for (const item of linked) {
          if (!item.runId) continue;
          const list = byRun.get(item.runId) ?? [];
          list.push(item.id);
          byRun.set(item.runId, list);
        }
        for (const [runId, ids] of byRun) {
          if (ids.length === 1) targetUuidByRun.set(runId, ids[0]!);
        }
      }

      if (targetCodeByRun.size > 0) {
        const byCode = await unwrapDb(db)
          .select({ id: purchaseTable.id, shortcode: purchaseTable.shortcode })
          .from(purchaseTable)
          .where(
            and(
              inArray(purchaseTable.shortcode, [...targetCodeByRun.values()]),
              notDeleted(purchaseTable),
            ),
          );
        const idByCode = new Map(
          byCode.map((item) => [item.shortcode, item.id]),
        );
        for (const [runId, code] of targetCodeByRun) {
          const uuid = idByCode.get(code);
          if (uuid) targetUuidByRun.set(runId, uuid);
        }
      }

      const refs = await lookupEntityReferences(
        db,
        "purchase",
        [...targetUuidByRun.values()],
        { includeDeleted: true },
      );
      const out = new Map<
        string,
        { id: PurchaseShortcode; name: string | null }
      >();
      for (const [runId, uuid] of targetUuidByRun) {
        const ref = refs.get(uuid);
        if (ref) out.set(runId, { id: ref.id, name: ref.name });
      }
      return out;
    });
    const actors = bind.batch(async (page) => {
      const [vendorRefs, partyRefs] = await Promise.all([
        vendors.load(page),
        parties.load(page),
      ]);
      return { vendors: vendorRefs, parties: partyRefs };
    });
    const relatedRuns = bind.batch(({ db, rows }) =>
      lookupEntityReferences(
        db,
        "run",
        rows.flatMap((row) => [row.parentRunId, row.predecessorRunId]),
        { includeDeleted: true },
      ),
    );
    const costs = bind.batch(async ({ db, rows }) => {
      const values = rows.length
        ? await unwrapDb(db)
            .select({ runId: aiUsage.runId, ...aiChargedCostSql() })
            .from(aiUsage)
            .where(
              and(
                inArray(
                  aiUsage.runId,
                  rows.map((row) => row.id),
                ),
              ),
            )
            .groupBy(aiUsage.runId)
        : [];
      return new Map(values.map((row) => [row.runId, row]));
    });
    const outcomes = bind.batch(async ({ db, rows }) =>
      readMailRunOutcomeCounts(
        db,
        rows.flatMap((row) =>
          row.purpose === runPurpose.enum.mail_import ? [row.id] : [],
        ),
      ),
    );
    const steps = bind.batch(async ({ db, rows }) => {
      const loaded = await readRunStepsForRuns(
        db,
        rows
          .filter((row) => usesStepWorkProgress(runPurpose.parse(row.purpose)))
          .map((row) => row.id),
      );
      const byRun = new Map<string, typeof loaded>();
      for (const step of loaded) {
        const group = byRun.get(step.runId) ?? [];
        group.push(step);
        byRun.set(step.runId, group);
      }
      const active = rows
        .filter((r) => r.status === "running")
        .map((r) => r.id);
      const waits = new Map<string, RunWaitingOn>();
      if (active.length) {
        const result = await unwrapDb(db).execute<
          RunWaitingOn & { id: string }
        >(sql`SELECT owners.id,w.* FROM unnest(${uuidArrayParam(active)}) owners(id)
          CROSS JOIN LATERAL (${runWaitSql(sql`owners.id`)}) w`);
        for (const row of result.rows) waits.set(row.id, row);
      }
      return { byRun, waits, now: new Date() };
    });
    const lineage = bind.batch(async ({ db, rows }) => {
      const ids = rows.map((row) => row.id);
      const [successors, rollups] = await Promise.all([
        ids.length
          ? unwrapDb(db)
              .select({
                predecessorRunId: runTable.predecessorRunId,
                shortcode: runTable.shortcode,
              })
              .from(runTable)
              .where(
                and(
                  inArray(runTable.predecessorRunId, ids),
                  notDeleted(runTable),
                ),
              )
              .orderBy(desc(runTable.startedAt))
          : Promise.resolve([]),
        readRunRollups(
          isTransaction(db) ? databaseForTransaction(db) : db,
          rows.map((row) => row.id),
        ),
      ]);
      const successorOf = new Map<string, string>();
      // Newest first: the first successor seen for a Run is its latest retry.
      for (const entry of successors)
        if (entry.predecessorRunId && !successorOf.has(entry.predecessorRunId))
          successorOf.set(entry.predecessorRunId, entry.shortcode);
      return {
        successorOf,
        rollupOf: new Map(rollups.map((rollup) => [rollup.runId, rollup])),
      };
    });
    // Commands are relative to their reader; an actorless read offers none.
    const commands = bind.batch(async ({ db, rows, context }) =>
      context.actor
        ? readRunCommands(
            isTransaction(db) ? databaseForTransaction(db) : db,
            rows.map((row) => row.id),
            context.actor,
          )
        : null,
    );
    // Linked records and Email subjects the phrases name: one query each.
    const links = bind.batch(async ({ db, rows }) => {
      const subjectIds = new Map<string, string[]>();
      for (const row of rows) {
        const sources = mailResearchRunInput.safeParse(row.input).data?.sources;
        if (sources)
          subjectIds.set(
            row.id,
            sources.map((source) => source.orderMailId),
          );
      }
      const importIds = rows.flatMap((row) => {
        const families = sweepRunInput.safeParse(row.input).data?.families;
        const statement = families?.find(
          (entry) => entry.family === "statement_transaction",
        );
        const importId =
          statement?.family === "statement_transaction" &&
          typeof statement.scope.importId === "string"
            ? statement.scope.importId
            : undefined;
        return importId ? [importId] : [];
      });
      const orderMailIds = [...new Set([...subjectIds.values()].flat())];
      const mailboxOf = new Map(
        rows.flatMap((row) => {
          const mailboxId = mailboxDiscoveryInput.safeParse(row.input).data
            ?.mailboxId;
          return mailboxId ? [[row.id, mailboxId] as const] : [];
        }),
      );
      const [imports, subjects, mailboxLabels] = await Promise.all([
        lookupEntityReferences(db, "transactionImport", importIds, {
          includeDeleted: true,
        }),
        orderMailIds.length
          ? unwrapDb(db)
              .select({
                orderMailId: emailTable.orderMailId,
                subject: emailTable.subject,
              })
              .from(emailTable)
              .where(
                and(
                  inArray(emailTable.orderMailId, orderMailIds),
                  isNull(emailTable.deletedAt),
                ),
              )
          : Promise.resolve([]),
        readMailboxLabels(db, [...mailboxOf.values()]),
      ]);
      const subjectOf = new Map(
        subjects.flatMap((entry) =>
          entry.orderMailId && entry.subject?.trim()
            ? [[entry.orderMailId, entry.subject.trim()] as const]
            : [],
        ),
      );
      return {
        mailboxLabelOf: new Map(
          [...mailboxOf].flatMap(([runId, mailboxId]) => {
            const label = mailboxLabels.get(mailboxId);
            return label ? [[runId, label] as const] : [];
          }),
        ),
        importCodeOf: new Map(
          [...imports].map(([id, entry]) => [id, String(entry.id)]),
        ),
        subjectsOf: new Map(
          [...subjectIds].map(([runId, ids]) => [
            runId,
            ids.flatMap((id) => {
              const subject = subjectOf.get(id);
              return subject ? [subject] : [];
            }),
          ]),
        ),
      };
    });
    // Keep browser payloads out of the shared projection. Only the member's
    // web session gets a receipt hint, never a delegated Run or API client.
    const browserResults = bind.batch(async ({ db, rows, context }) => {
      const viewer = context.actor;
      const hints = new Map<string, string>();
      if (
        !viewer ||
        viewer.channel !== "web" ||
        viewer.runId ||
        viewer.agentId ||
        viewer.oauthClientId
      )
        return hints;
      const ids = rows
        .filter(
          (row) =>
            row.purpose === "background" &&
            row.status === "completed" &&
            row.actorUserId === viewer.userId &&
            row.ledgerPartyId,
        )
        .map((row) => row.id);
      if (!ids.length) return hints;
      const records = await unwrapDb(db)
        .select({ id: runTable.id, input: runTable.input })
        .from(runTable)
        .innerJoin(ledgerParty, eq(ledgerParty.id, runTable.ledgerPartyId))
        .where(
          and(
            inArray(runTable.id, ids),
            eq(runTable.actorUserId, viewer.userId),
            eq(ledgerParty.userId, viewer.userId),
            eq(ledgerParty.kind, "member"),
            isNull(ledgerParty.deletedAt),
            sql`${runTable.input}->>'kind' = 'browser_evidence'`,
          ),
        );
      for (const record of records) {
        const data = browserEvidenceRunInput.safeParse(record.input).data;
        if (
          data?.approval.kind !== "missing_order" ||
          data.result?.kind !== "missing_order"
        )
          continue;
        const suffix = data.approval.orderNumber.slice(-4);
        const outcome = data.result.orderFound
          ? "Found in order history"
          : "Not found on the pages checked";
        hints.set(record.id, `Order ending in ${suffix} · ${outcome}`);
      }
      return hints;
    });
    const phrases = bind.batch(async (page) => {
      // Pair loaders two at a time to match the two-socket Worker request DB pool.
      const [actor, outcome] = await Promise.all([
        actors.load(page),
        outcomes.load(page),
      ]);
      const [step, runs] = await Promise.all([
        steps.load(page),
        relatedRuns.load(page),
      ]);
      const [line, link] = await Promise.all([
        lineage.load(page),
        links.load(page),
      ]);
      const [research, browser] = await Promise.all([
        readResearchOutcomes(page.db, page.rows),
        browserResults.load(page),
      ]);
      return { actor, outcome, step, line, link, runs, research, browser };
    });
    const summaries = bind.batch(async ({ db, rows }) =>
      readRunAiSummaries(
        db,
        rows.filter(
          (row) =>
            row.purpose !== "purchase_repair" ||
            !publicResearchProductId(row.input),
        ),
      ),
    );
    const phraseContext = (
      row: RunRow,
      loaded: Awaited<ReturnType<typeof phrases.load>>,
      viewerUserId: string | null,
    ): RunPhraseContext => {
      const { actor, outcome, step, line, link } = loaded;
      const successor = line.successorOf.get(row.id) ?? null;
      const rollup = line.rollupOf.get(parseShortcodeFor("run", row.shortcode));
      const linked = (id: string | null) => {
        const found = id ? loaded.runs.get(id) : undefined;
        return found
          ? { entity: "run", code: found.id, label: found.name }
          : null;
      };
      const importId = sweepRunInput
        .safeParse(row.input)
        .data?.families.flatMap((entry) =>
          entry.family === "statement_transaction" &&
          typeof entry.scope.importId === "string" &&
          entry.scope.importId
            ? [entry.scope.importId]
            : [],
        )[0];
      const importCode = importId ? link.importCodeOf.get(importId) : undefined;
      return {
        viewerUserId,
        vendorName: row.vendorId
          ? (actor.vendors.get(row.vendorId)?.name ?? null)
          : null,
        partyName: row.ledgerPartyId
          ? (actor.parties.get(row.ledgerPartyId)?.name ?? null)
          : null,
        parent: linked(row.parentRunId),
        predecessor: linked(row.predecessorRunId),
        importRecord: importCode
          ? { entity: "transactionImport", code: importCode, label: null }
          : null,
        emailSubjects: link.subjectsOf.get(row.id) ?? [],
        mailboxLabel: link.mailboxLabelOf.get(row.id) ?? null,
        successorCode: successor,
        displayStatus: runDisplayStatus.parse(row[DISPLAY_STATUS_INPUT]),
        stalled: rollup?.stalled ?? false,
        outcomeCounts:
          row.purpose === runPurpose.enum.mail_import
            ? (outcome.get(row.id) ?? emptyMailRunOutcomeCounts())
            : null,
        workProgress: runWorkProgressOf(
          row,
          step.byRun,
          step.now,
          step.waits.get(row.id),
        ),
        wallTime: runWallTime(row),
      };
    };
    return [
      phrases.fields(
        rawRunOut.pick({
          displayName: true,
          whyLine: true,
          outcomeLine: true,
          stateReason: true,
          progressMeter: true,
        }),
        (row, loaded, { context }) => {
          const phrase = phraseContext(
            row,
            loaded,
            context.actor?.userId ?? null,
          );
          return {
            displayName: runTitle(row, phrase),
            whyLine: runWhyLine(row, phrase),
            outcomeLine:
              loaded.browser.get(row.id) ??
              loaded.research.get(row.id)?.sort().join(" • ") ??
              runOutcomeLine(row, phrase),
            stateReason:
              loaded.step.waits.get(row.id)?.cause === SHOP_RATE_LIMIT_WAIT
                ? null
                : runStateReason(row, phrase),
            progressMeter: runProgressMeter(
              row,
              phrase,
              loaded.research.get(row.id)?.length,
            ),
          };
        },
      ),
      phrases.fields(
        rawRunOut.pick({ whatLine: true, openItems: true }),
        (row, loaded, { context }) => {
          const phrase = phraseContext(
            row,
            loaded,
            context.actor?.userId ?? null,
          );
          return {
            whatLine: runWhatLine(row, phrase),
            openItems: runOpenItems(row, phrase),
          };
        },
        { scope: "detail" },
      ),
      summaries.fields(
        rawRunOut.pick({ aiSummary: true }),
        (row, loaded) => ({ aiSummary: loaded.get(row.id) ?? null }),
        { scope: "detail" },
      ),
      costs.fields(
        rawRunOut.pick({
          chargedCost: true,
          chargedUnpricedCount: true,
          chargedCostLabel: true,
        }),
        (row, loaded) => {
          const summary = loaded.get(row.id);
          const chargedCost = summary?.chargedCost ?? 0;
          const chargedUnpricedCount = summary?.chargedUnpricedCount ?? 0;
          return {
            chargedCost,
            chargedUnpricedCount,
            chargedCostLabel: summary
              ? runCostLabel(chargedCost, chargedUnpricedCount)
              : null,
          };
        },
      ),
      outcomes.fields(
        rawRunOut.pick({ outcomeCounts: true }),
        (row, loaded) => ({
          outcomeCounts:
            row.purpose === runPurpose.enum.mail_import
              ? (loaded.get(row.id) ?? emptyMailRunOutcomeCounts())
              : null,
        }),
      ),
      lineage.fields(
        rawRunOut.pick({
          successorRunId: true,
          waitingOn: true,
          stalled: true,
        }),
        (row, { successorOf, rollupOf }) => {
          const successor = successorOf.get(row.id) ?? null;
          const rollup = rollupOf.get(parseShortcodeFor("run", row.shortcode));
          return {
            successorRunId: successor
              ? parseShortcodeFor("run", successor)
              : null,
            waitingOn: rollup?.waitingOn ?? null,
            stalled: rollup?.stalled ?? false,
          };
        },
      ),
      commands.fields(
        rawRunOut.pick({ availableCommands: true, commandRefusals: true }),
        (row, loaded) => ({
          availableCommands: loaded?.get(row.id)?.availableCommands ?? [],
          commandRefusals: loaded?.get(row.id)?.commandRefusals ?? null,
        }),
      ),
      vendors.fields(
        rawRunOut.pick({ vendorId: true, vendorName: true }),
        (row, refs) => {
          const vendor = row.vendorId ? refs.get(row.vendorId) : undefined;
          return {
            vendorId: vendor?.id ?? null,
            vendorName: vendor?.name ?? null,
          };
        },
      ),
      parties.fields(
        rawRunOut.pick({ ledgerPartyId: true, ledgerPartyName: true }),
        (row, refs) => {
          const party = row.ledgerPartyId
            ? refs.get(row.ledgerPartyId)
            : undefined;
          return {
            ledgerPartyId: party?.id ?? null,
            ledgerPartyName: party?.name ?? null,
          };
        },
      ),
      targetPurchases.fields(
        rawRunOut.pick({ purchaseId: true, purchaseName: true }),
        (row, refs) => {
          const target = refs.get(row.id);
          return {
            purchaseId: target?.id ?? null,
            purchaseName: target?.name ?? null,
          };
        },
      ),
      relatedRuns.fields(
        rawRunOut.pick({ parentRunId: true, predecessorRunId: true }),
        (row, refs) => ({
          parentRunId: row.parentRunId
            ? (refs.get(row.parentRunId)?.id ?? null)
            : null,
          predecessorRunId: row.predecessorRunId
            ? (refs.get(row.predecessorRunId)?.id ?? null)
            : null,
        }),
      ),
      actors.fields(
        rawRunOut.pick({ iconEntity: true }),
        (row, { vendors, parties }) => {
          const vendor = row.vendorId ? vendors.get(row.vendorId) : undefined;
          const party = row.ledgerPartyId
            ? parties.get(row.ledgerPartyId)
            : undefined;
          return {
            iconEntity: activityIconEntity({
              kind: runPurpose.parse(row.purpose),
              subjectId: vendor?.id ?? null,
              ledgerPartyId: party?.id ?? null,
            }),
          };
        },
      ),
      bind(rawRunOut.pick({ wallTime: true }), (row) => ({
        wallTime: runWallTime(row),
      })),
      steps.fields(
        rawRunOut.pick({ workProgress: true, activityAt: true }),
        (row, { byRun, now, waits }) => {
          const runSteps = byRun.get(row.id) ?? [];
          const workProgress = runWorkProgressOf(
            row,
            byRun,
            now,
            waits.get(row.id),
          );
          const activityAt =
            [
              row.heartbeatAt?.toISOString(),
              row.liveProgress?.createdAt,
              ...runSteps.map((step) => step.updatedAt.toISOString()),
            ]
              .filter((value) => value !== undefined)
              .sort((a, b) => Date.parse(a) - Date.parse(b))
              .at(-1) ?? null;
          return { workProgress, activityAt };
        },
      ),
    ];
  },
} satisfies ListReadOptions<RunRow>;

const runWallTime = (row: Pick<RunRow, "startedAt" | "endedAt">) =>
  row.endedAt
    ? formatDuration(
        Math.max(0, row.endedAt.getTime() - row.startedAt.getTime()),
      )
    : "In progress";

/**
 * The step ledger's phases, else the live work samples, else none. A
 * chosen-processor photo Run's stage comes from its photo lifecycle, which
 * this batched read does not load, so its saved samples can name an old stage
 * and are not reported.
 */
function runWorkProgressOf(
  row: RunRow,
  byRun: ReadonlyMap<string, Awaited<ReturnType<typeof readRunStepsForRuns>>>,
  now: Date,
  waitingOn?: RunWaitingOn,
) {
  const hold = waitingOn ?? runPauseHold(row);
  const runSteps = byRun.get(row.id) ?? [];
  const samples =
    !row.endedAt && usesPhotoLifecycle(row)
      ? undefined
      : runWorkSamples.safeParse(row.liveProgress?.work).data;
  return (
    readRunStepWorkProgress(runSteps, row.status, row.startedAt, now, hold) ??
    (samples
      ? {
          current: readRunWorkPhase(samples.current, row.status, now, hold),
          completed: samples.completed.map((sample) =>
            readRunWorkPhase(sample, "completed", now),
          ),
        }
      : null)
  );
}

const runPurposeSelection = z
  .object({
    purpose: z.unknown().optional(),
    ids: z.array(z.string()).optional(),
  })
  .passthrough();

/**
 * Automatic work nobody opens: old grouping Runs always, routine passes once they ended,
 * and mail discovery once it completed, since its failures need a member.
 */
const runOpenedPopulationSql = () =>
  sql`${notInArray(runTable.purpose, ["ai_suggest", "background"])} AND (
    ${notInArray(runTable.purpose, ["ai_refresh", "connection_discovery", "derived_refresh"])}
    OR ${inArray(runTable.status, ["running", "paused", "paused_auth"])}
  ) AND (
    ${runTable.purpose} <> ${"mail_discovery"}
    OR ${runTable.status} <> ${"completed"}
  )`;

const runPurposeLabelSql = sql`COALESCE(${JSON.stringify(RUN_PURPOSE_LABEL)}::jsonb ->> ${outer(runTable.purpose)}, ${outer(runTable.purpose)})`;

export const runScaffold = listScaffold("run", runTable, {
  readSchema: runRepositoryReadSchema,
  // An explicit purpose or identity filter keeps hidden history directly accessible.
  population: (filters) => {
    const { purpose, ids } = parseInput(runPurposeSelection, filters);
    return purpose === undefined && ids === undefined
      ? runOpenedPopulationSql()
      : sql`true`;
  },
  derived: {
    stalled: listReadValue(() => runStalledSql({ population: true })),
    needsAttention: listReadValue(() => runNeedsAttentionSql()),
    displayStatus: listReadValue(() => ({
      sql: runDisplayStatusSql(),
      match: (selection) => {
        if (!("options" in selection)) return undefined;
        const options = selection.options;
        // Only these statuses can become Retried, Paused or Waiting for funding.
        const exceptional = [
          runStatus.enum.failed,
          runStatus.enum.needs_review,
          runStatus.enum.paused_auth,
        ];
        const direct = runStatus.options.filter(
          (status) =>
            !exceptional.some((item) => item === status) &&
            options.includes(status),
        );
        return sql`(${inArray(runTable.status, direct)} OR
          (${inArray(runTable.status, exceptional)} AND ${runDisplayStatusSql()} = ANY(${textArrayParam(options)})))`;
      },
    })),
  },
  read: {
    ...runRead,
    omitStoredColumns: ["progressHistory", "progressEventIds"],
    // A full phrase needs the page's loaded context; a bare label names the kind.
    title: runPurposeLabelSql,
    // Keys outside the read schema are helper columns the bindings read.
    columns: {
      [DISPLAY_STATUS_INPUT]: () => runDisplayStatusSql(),
      // Run phrases parse these inputs. Other Run inputs belong to execution
      // and can be large, so the shared presentation read omits their payloads.
      input: sql`CASE
        WHEN ${runTable.purpose} IN (${runPurpose.enum.mail_discovery}, ${runPurpose.enum.account_sync})
          OR (${runTable.purpose} = ${runPurpose.enum.purchase_repair} AND ${runTable.input}->>'publicResearch' = 'true')
          OR ${runTable.input}->>'kind' = ANY(${textArrayParam(runPhraseInputKinds)})
        THEN ${runTable.input}
        WHEN ${runTable.purpose} = ${runPurpose.enum.purchase_repair}
        THEN jsonb_build_object(
          'mode', ${runTable.input}->>'mode',
          'purchaseId', ${runTable.input}->>'purchaseId',
          'purchaseShortcode', ${runTable.input}->>'purchaseShortcode',
          'targets', ${runTable.input}->'targets',
          'focusPurchaseShortcodes', ${runTable.input}->'focusPurchaseShortcodes'
        )
      END`,
    },
  },
});

const reader = createEntityReader({
  entity: "run",
  scaffold: runScaffold,
  output: rawRunOut,
});

/** One live Run by public code, or null. */
export const readRun = reader.getByShortcode;
/** One live Run by internal id; throws when absent. */
export const readRunById = reader.getByID;

/** Import status needs the shared projection, without unrelated entity-quality hydration. */
export async function getRunHeaderByShortcode(db: Database, shortcode: string) {
  const schema = rawRunOut.omit({
    dataQuality: true,
    availableCommands: true,
    commandRefusals: true,
  });
  const [row] = (
    await runScaffold.get(
      db,
      [shortcode],
      selectedListProjection(
        runRepositoryReadSchema,
        Object.keys(schema.shape),
      ),
    )
  ).data;
  return row === undefined ? undefined : schema.parse(row);
}

/** Declared `lifecycle: "readOnly"`: the run service and importers own writes. */
export const runRepository = defineRepository("run", {
  schemas: runSchemaBindings,
  scaffold: runScaffold,
});
