import { activityIconEntity } from "@cubby/schemas/activity";
import { browserEvidenceRunInput } from "@cubby/schemas/browser-repair";
import { runRawOut as rawRunOut } from "@cubby/schemas/entity-contracts/run";
import { parseShortcodeFor, runEntityId } from "@cubby/schemas/identifiers";
import { mailboxDiscoveryInput } from "@cubby/schemas/mailbox-research";
import {
  mailResearchRunInput,
  RUN_PURPOSE_LABEL,
  runDisplayStatus,
  runInputsErased,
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
  image as imageTable,
  ledgerParty,
  photoRunImage,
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

import { AGENT_RETRYABLE, runActionReasons } from "../run-control-rules";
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
import { UNRESOLVED_TARGET_STATES } from "./purpose-lifecycle";
import { readRunStepsForRuns } from "./run-step";
import {
  emptyMailRunOutcomeCounts,
  listRunTargetOutcomes,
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
      const mailIds = rows
        .filter((row) => row.purpose === "mail_import")
        .map((row) => row.id);
      const [successors, rollups, held] = await Promise.all([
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
        mailIds.length
          ? unwrapDb(db)
              .selectDistinct({ id: emailTable.runId })
              .from(emailTable)
              .where(
                and(inArray(emailTable.runId, mailIds), notDeleted(emailTable)),
              )
          : Promise.resolve([]),
      ]);
      const mailOwners = new Set(held.map((row) => row.id));
      const successorOf = new Map<string, string>();
      // Newest first: the first successor seen for a Run is its latest retry.
      for (const entry of successors)
        if (entry.predecessorRunId && !successorOf.has(entry.predecessorRunId))
          successorOf.set(entry.predecessorRunId, entry.shortcode);
      // Retry carries only unresolved targets; a row offers it only when
      // there are some, so the action is disabled rather than refused.
      // Batch by purpose to avoid per-row N+1 waterfalls across list pages.
      const unresolvedOf = new Map<string, number>();
      const retryable = rows.filter(
        (row) => AGENT_RETRYABLE.has(row.status) && !successorOf.has(row.id),
      );
      const photoIds = retryable
        .filter((row) => row.purpose === runPurpose.enum.photo_inventory)
        .map((row) => runEntityId.parse(row.id));
      const mailRetryIds = retryable
        .filter((row) => row.purpose === runPurpose.enum.mail_import)
        .map((row) => runEntityId.parse(row.id));
      for (const row of retryable) {
        if (row.purpose === runPurpose.enum.purchase_repair)
          unresolvedOf.set(row.id, 0);
      }
      const client = unwrapDb(db);
      const [photoCounts, mailOwnersRows] = await Promise.all([
        photoIds.length
          ? client
              .select({
                runId: photoRunImage.runId,
                count: sql<number>`count(*)::int`,
              })
              .from(photoRunImage)
              .innerJoin(imageTable, eq(imageTable.id, photoRunImage.imageId))
              .where(
                and(
                  inArray(photoRunImage.runId, photoIds),
                  sql`${photoRunImage.state} = ANY(${textArrayParam([...UNRESOLVED_TARGET_STATES])})`,
                ),
              )
              .groupBy(photoRunImage.runId)
          : Promise.resolve([]),
        mailRetryIds.length
          ? client
              .select({
                id: runTable.id,
                input: runTable.input,
                retirementReason: runTable.retirementReason,
              })
              .from(runTable)
              .where(inArray(runTable.id, mailRetryIds))
          : Promise.resolve([]),
      ]);
      if (photoIds.length) {
        const byRun = new Map(photoCounts.map((c) => [c.runId, c.count]));
        for (const id of photoIds) unresolvedOf.set(id, byRun.get(id) ?? 0);
      }
      if (mailRetryIds.length) {
        const [receipts, ownedEmails] = await Promise.all([
          listRunTargetOutcomes(client, mailRetryIds),
          client
            .select({
              runId: emailTable.runId,
              orderMailId: emailTable.orderMailId,
              status: emailTable.status,
            })
            .from(emailTable)
            .where(inArray(emailTable.runId, mailRetryIds)),
        ]);
        const receiptsByRun = new Map<string, typeof receipts>();
        for (const receipt of receipts) {
          const group = receiptsByRun.get(receipt.runId) ?? [];
          group.push(receipt);
          receiptsByRun.set(receipt.runId, group);
        }
        const ownedByRun = new Map<string, Map<string, string>>();
        for (const email of ownedEmails) {
          if (!email.runId || !email.orderMailId) continue;
          const map = ownedByRun.get(email.runId) ?? new Map<string, string>();
          map.set(email.orderMailId, email.status);
          ownedByRun.set(email.runId, map);
        }
        for (const owner of mailOwnersRows) {
          if (runInputsErased(owner.retirementReason) && owner.input === null) {
            unresolvedOf.set(owner.id, 0);
            continue;
          }
          const parsed = mailResearchRunInput.safeParse(owner.input);
          if (!parsed.success) continue;
          const owned = ownedByRun.get(owner.id);
          if (!owned?.size) {
            unresolvedOf.set(owner.id, 0);
            continue;
          }
          const runReceipts = receiptsByRun.get(owner.id) ?? [];
          let unresolved = 0;
          for (const source of parsed.data.sources) {
            const status = owned.get(source.orderMailId);
            // Unowned sources have transferable: false and are never counted.
            if (status === undefined) continue;
            const outcome = runReceipts
              .filter(
                (item) =>
                  item.workKey === source.orderMailId &&
                  (item.targetFingerprint === source.checksum ||
                    // Migrated hashes include a retired research version.
                    (item.operationId.startsWith("migrated-target:") &&
                      item.entityKind === "run" &&
                      item.entityId === owner.id &&
                      item.sourceKind === "mail_message" &&
                      item.sourceExternalKey === source.orderMailId)),
              )
              .sort((a, b) =>
                (b.completedAt ?? "").localeCompare(a.completedAt ?? ""),
              )[0];
            const state =
              outcome?.state ??
              (status === "completed"
                ? "completed"
                : status === "researching"
                  ? "pending"
                  : "unresolved");
            if (UNRESOLVED_TARGET_STATES.has(state)) unresolved += 1;
          }
          unresolvedOf.set(owner.id, unresolved);
        }
      }
      return {
        successorOf,
        mailOwners,
        unresolvedOf,
        rollupOf: new Map(rollups.map((rollup) => [rollup.runId, rollup])),
      };
    });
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
          const chargedCost = loaded.get(row.id)?.chargedCost ?? 0;
          const chargedUnpricedCount =
            loaded.get(row.id)?.chargedUnpricedCount ?? 0;
          return {
            chargedCost,
            chargedUnpricedCount,
            chargedCostLabel: runCostLabel(chargedCost, chargedUnpricedCount),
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
          actionReasons: true,
        }),
        (row, { successorOf, unresolvedOf, rollupOf, mailOwners }) => {
          const successor = successorOf.get(row.id) ?? null;
          const rollup = rollupOf.get(parseShortcodeFor("run", row.shortcode));
          return {
            successorRunId: successor
              ? parseShortcodeFor("run", successor)
              : null,
            waitingOn: rollup?.waitingOn ?? null,
            stalled: rollup?.stalled ?? false,
            actionReasons: runActionReasons({
              ...row,
              hasSuccessor: successor !== null,
              receiptRepair:
                row.purpose === "mail_import" &&
                Boolean(
                  mailResearchRunInput.safeParse(row.input).data?.receiptRepair,
                ),
              unresolvedTargets: unresolvedOf.get(row.id),
              hasOwnedInputs:
                row.purpose === "mail_import"
                  ? mailOwners.has(row.id)
                  : undefined,
            }),
          };
        },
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
        THEN jsonb_build_object('mode', ${runTable.input}->>'mode')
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
  const schema = rawRunOut.omit({ dataQuality: true });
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
