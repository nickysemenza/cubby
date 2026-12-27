import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import { mailAttemptResult } from "@cubby/schemas/purchase-agent-services";
import { preparePurchaseImportOut } from "@cubby/schemas/purchase-import";
import { testUserId } from "@cubby/schemas/testing";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { JsonObject } from "@earendil-works/pi-ai";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import { fromPartial } from "@total-typescript/shoehorn";
import { and, eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { z } from "zod";

import {
  cubbyMcpExtension,
  cubbyToolResult,
  runMcpClient,
} from "~/domains/purchase-agent/server/service/cubby-mcp";
import {
  mailAttempts,
  mailExtraction,
} from "~/domains/purchase-agent/server/service/mail-attempts";
import { runServicesFor } from "~/domains/purchase-import/server/operations/agent-services";
import * as gmail from "~/domains/purchase-import/server/repo/gmail/provider";
import { setHouseholdReceiptLookup } from "~/domains/purchase-import/server/repo/mail-import-settings";
import { authorizePurchaseAgent } from "~/domains/purchase-import/server/repo/purchase-agent-workerd.fixtures";
import {
  ORDER,
  pageText,
} from "~/domains/retailer-capture/server/operations/itemize-purchase.fixtures";
import { readRunById } from "~/domains/run/server/repo/run";
import {
  canDispatchRunCoordinator,
  controlRun,
  acknowledgeRunCoordinator,
  resumeAuthorizedRuns,
} from "~/domains/run/server/repo/run-control";
import { loadRunDetail } from "~/domains/run/server/repo/run-detail";
import { pollUntil } from "~/lib/retry";
import type { Database } from "~/server/db";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { withMoneyLock } from "~/server/db/money-lock";
import {
  email,
  run,
  runOperation,
  shipment,
  sourceOrderObservation,
} from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";
import { purchaseAgentToolCatalog } from "~/server/mcp/agent-tool-catalog";

import {
  investigationFixture,
  plainMailPart,
  receiptCandidate,
  receiptCommit,
  RECEIPT_TIME,
  syntheticGmail,
} from "./investigation.fixtures";

describe("one Pi receipt investigation", () => {
  const ctx = withTestDb();
  const fixture = investigationFixture(ctx);
  const {
    q,
    household,
    runRow,
    actorRow,
    addMember,
    connectMailbox,
    startInvestigation,
    classifyReceipt,
    queued,
  } = fixture;

  afterEach(() => vi.restoreAllMocks());

  it.each([
    "book",
    "book shared",
    "cancel during prepare",
    "cancel during commit",
  ] as const)(
    "runs one investigation through ordinary MCP and can %s",
    async (outcome) => {
      const home = await household();
      const member = await actorRow();
      const mailboxId = "synthetic-one-pi-receipt";
      const shared = outcome === "book shared";
      const mailboxEmail = shared
        ? "synthetic-one-pi-owner@example.test"
        : member.email;
      const userId = shared
        ? testUserId("synthetic-one-pi-owner")
        : ctx.actor.userId;
      const party = shared
        ? await addMember(userId, "Other synthetic member", mailboxEmail)
        : home.party;
      const mailboxOwner = { userId, ledgerPartyId: party.id };
      await connectMailbox(mailboxId, userId);
      const share = (enabled: boolean) =>
        setHouseholdReceiptLookup(ctx.db, { mailboxId, enabled }, mailboxOwner);
      if (shared) await share(true);
      const original = {
        id: "exact-receipt",
        internalDate: String(Date.parse(RECEIPT_TIME)),
        payload: {
          ...plainMailPart(pageText().split("\nPayment method\n")[0]!),
          headers: [
            {
              name: "From",
              value: `${home.vendor.name} <orders@mail.store.example>`,
            },
            { name: "To", value: mailboxEmail },
            { name: "Subject", value: "Your order receipt" },
            {
              name: "Authentication-Results",
              value: "mx.google.com; dmarc=pass header.from=store.example",
            },
          ],
        },
      };
      const provider = syntheticGmail(
        async () => ({ messages: [original] }),
        async () => original,
        mailboxEmail,
      );
      vi.spyOn(gmail, "gmailProviderForUser").mockResolvedValue(provider);
      const target = await insertWithShortcode(ctx.db, "shipment", {
        name: "Synthetic shipment",
        purpose: "incoming",
        orderId: ORDER,
        resolvedSellerVendorId: home.vendor.id,
      });
      const dispatched = () =>
        queued.mock.calls
          .map(([message]) => message)
          .filter(
            ({ purpose }) =>
              purpose === "purchase_repair" || purpose === "mail_import",
          )
          .map(({ runId: id }) => id);
      queued.mockClear();
      const { runId } = await startInvestigation(
        home.party,
        {
          target: {
            entity: "shipment",
            id: parseShortcodeFor("shipment", target.shortcode),
          },
          intent: "find_purchase",
          mode: "repair",
        },
        member,
      );
      const parentId = parseEntityId("run", runId);
      const { dispatchEventId: generation } = await runRow(runId);
      if (!generation) throw new Error("Missing investigation generation");
      await authorizePurchaseAgent(ctx.db, ctx.actor.userId);
      expect(
        await acknowledgeRunCoordinator(ctx.db, {
          runId: parentId,
          eventId: generation,
        }),
      ).toBe(true);

      const services = runServicesFor(
        fromPartial<Env>({
          HYPERDRIVE: fromPartial({ connectionString: ctx.databaseUrl }),
          BACKGROUND_QUEUE: fromPartial({
            send: async (message: { kind?: string }) => {
              if (message.kind === "run_step") queued(message);
            },
          }),
        }),
        { waitUntil: (work) => void work.catch(() => {}) },
        runId,
      );
      const state = new Map<string, string>();
      const attempts = mailAttempts({
        read: (key) => state.get(key),
        write: (key, value) => {
          state.set(key, value);
        },
      });
      const model = () => "synthetic-model";
      const signal = new AbortController().signal;
      const toolContext = { ...BACKGROUND_CONTEXT, abortSignal: signal };
      const recordAttempt: typeof services.mailAttempt = async (attempt) =>
        mailAttemptResult.parse(
          await services.receiptWork(
            { kind: "attempt", generation, attempt },
            model(),
            signal,
          ),
        );
      let loseCommitAnswer = true;
      const invoke = runMcpClient(
        () => ({
          ...services,
          receiptWork: async (input, ...args) => {
            const response = await services.receiptWork(input, ...args);
            if (
              input.kind === "call" &&
              input.args.action === "commit" &&
              loseCommitAnswer
            ) {
              loseCommitAnswer = false;
              throw new Error("Synthetic lost commit acknowledgement");
            }
            return response;
          },
        }),
        model,
        "purchase_repair",
        (work) => {
          attempts.observeClaim(work);
          return attempts.source() !== undefined;
        },
      );
      const tool = cubbyMcpExtension(
        purchaseAgentToolCatalog("purchase_repair", "repair"),
        invoke,
        async () => generation,
        runId,
        true,
        undefined,
        undefined,
        attempts.source,
        (commit, write) => attempts.publish(commit, write, recordAttempt),
        true,
      );
      const call = async (
        name: string,
        action: string,
        input: JsonObject,
        id = typeof input.operationId === "string" ? input.operationId : action,
        wake = false,
      ) => {
        const registered = tool.tools?.find(
          ({ name: key }) => key === `mcp__cubby__${name}`,
        );
        if (!registered) throw new Error(`Missing MCP tool ${name}`);
        const args = {
          action,
          input,
          _runExecution: { operationId: id, runId: crypto.randomUUID() },
        };
        const api = fromPartial<ToolExecutionApi>({
          taskId: id,
          getTask: async () => undefined,
          now: () => 0,
          details: async () => {},
          ...(wake && {
            wake: fromPartial({}),
            checkpoint: { recheck: 0, status: "classification_pending" },
          }),
        });
        return registered.execute(args, api, toolContext);
      };

      await expect(call("purchase_import", "prepare", {})).rejects.toThrow(
        /Acquire the exact receipt/,
      );
      expect(
        purchaseAgentToolCatalog("purchase_repair", "investigate").map(
          ({ name }) => name,
        ),
      ).toEqual(["run_read"]);
      const search = await call("run_read", "investigation_mail_search", {
        anchor: { kind: "order", value: ORDER },
      });
      const {
        candidates: [lead],
      } = z
        .object({
          candidates: z.array(z.object({ candidate: z.string() })),
        })
        .parse(search.structuredOutput);
      const selection = { candidate: lead!.candidate, importOrder: true };
      await expect(
        call("run", "investigation_mail_acquire", selection),
      ).resolves.toMatchObject({ kind: "sleep" });
      await classifyReceipt(provider, {
        ...mailboxOwner,
        mailboxId,
        messageId: original.id,
      });
      if (shared) {
        const [retained] = await q()
          .select()
          .from(email)
          .where(eq(email.mailboxId, mailboxId));
        await q()
          .insert(decision)
          .values({
            channel: "assignment",
            subject: `email:${retained!.id}`,
            slot: "purchaser",
            field: "purchaser",
            kind: "set",
            value: { checksum: retained!.checksum, partyId: home.party.id },
            actorKind: "member",
            actorId: ctx.actor.userId,
          });
      }
      const acquired = await call(
        "run",
        "investigation_mail_acquire",
        selection,
        undefined,
        true,
      );
      expect(acquired).toMatchObject({
        structuredOutput: {
          status: "import_claimed",
          original: {
            read: { boundToRun: true },
            email: { mailboxId, messageId: original.id },
          },
        },
      });

      const [child] = await q()
        .select()
        .from(run)
        .where(eq(run.parentRunId, parentId));
      expect(await loadRunDetail(ctx.db, child!.shortcode)).toMatchObject({
        dispatch: { state: "managed_by_parent", eventId: null },
        restartInputs: null,
      });
      const receiptControlRefusal =
        "This receipt belongs to its initiating investigation. Control that Run instead.";
      expect((await readRunById(ctx.db, child!.id)).actionReasons?.pause).toBe(
        receiptControlRefusal,
      );
      await expect(
        controlRun(ctx.db, ctx.actor, {
          action: "pause",
          runPublicId: parseShortcodeFor("run", child!.shortcode),
        }),
      ).rejects.toThrow(receiptControlRefusal);
      const childDispatch = {
        runId: child!.id,
        eventId: child!.dispatchEventId!,
      };
      expect(await canDispatchRunCoordinator(ctx.db, childDispatch)).toBe(
        false,
      );
      expect(await acknowledgeRunCoordinator(ctx.db, childDispatch)).toBe(
        false,
      );
      expect(
        await resumeAuthorizedRuns(
          ctx.db,
          ctx.actor.userId,
          new Date(Date.now() + 90_000),
        ),
      ).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ id: child!.id })]),
      );
      expect(dispatched()).toEqual([runId]);

      await expect(
        call("purchase_import_read", "operation_status", {
          operationId: "investigation-receipt-claim",
        }),
      ).rejects.toThrow(/preparation or commit/);
      await expect(
        services.receiptWork(
          { kind: "claim", generation: crypto.randomUUID() },
          model(),
          signal,
        ),
      ).rejects.toThrow(/generation/);
      const verifyCancellation = async (
        write: () => ReturnType<typeof call>,
        operationId: string,
      ) => {
        const parent = await runRow(runId);
        const moneyReady = Promise.withResolvers<number>();
        const releaseMoney = Promise.withResolvers<void>();
        const money = withMoneyLock(ctx.db, async (tx) => {
          const {
            rows: [session],
          } = await getDb(tx).execute<{ pid: number }>(
            sql`SELECT pg_backend_pid() AS pid`,
          );
          moneyReady.resolve(session!.pid);
          await releaseMoney.promise;
        });
        const writerBlockedBy = (db: Database, pid: number) =>
          pollUntil(
            async () => {
              const {
                rows: [writer],
              } = await getDb(db).execute<{ pid: number }>(
                sql`SELECT pid FROM pg_stat_activity
                    WHERE datname = current_database() AND ${pid} = any(pg_blocking_pids(pid))`,
              );
              return writer?.pid;
            },
            {
              label: "receipt writer blocked in PostgreSQL",
              timeoutMs: 4500,
              intervalMs: 20,
            },
          );
        let pending: ReturnType<typeof call> | undefined;
        try {
          const moneyPid = await Promise.race([
            moneyReady.promise,
            money.then(() => {
              throw new Error("Money gate closed before the writer started.");
            }),
          ]);
          pending = write();
          // Retain both outcomes, including a deadlock before cancellation returns.
          void pending.catch(() => {});
          const writerPid = await writerBlockedBy(ctx.db, moneyPid);
          const cancelled = await withTransactionDatabase(
            ctx.db,
            async (tx) => {
              await getDb(tx).execute(sql`SET LOCAL lock_timeout = '3s'`);
              await getDb(tx)
                .select({ id: run.id })
                .from(run)
                .where(eq(run.id, parentId))
                .for("no key update");
              const {
                rows: [session],
              } = await getDb(tx).execute<{ pid: number }>(
                sql`SELECT pg_backend_pid() AS pid`,
              );
              releaseMoney.resolve();
              expect(await writerBlockedBy(tx, session!.pid)).toBe(writerPid);
              return controlRun(tx, ctx.actor, {
                runPublicId: parseShortcodeFor("run", parent.shortcode),
                action: "cancel",
              });
            },
          );
          expect(cancelled.status).toBe("cancelled");
          expect(await pending).toMatchObject({
            isError: true,
            output: expect.arrayContaining([
              expect.objectContaining({
                text: expect.stringContaining(
                  "investigation is no longer authorized",
                ),
              }),
            ]),
          });
        } finally {
          releaseMoney.resolve();
          await Promise.allSettled(pending ? [money, pending] : [money]);
        }
        const [closed] = await q()
          .select()
          .from(run)
          .where(eq(run.id, child!.id));
        expect(closed).toMatchObject({
          status: "needs_review",
          coordinatorStartedAt: null,
        });
        const [held] = await q()
          .select()
          .from(email)
          .where(eq(email.mailboxId, mailboxId));
        expect(held).toMatchObject({ status: "unsettled", runId: child!.id });
        expect(
          await q()
            .select()
            .from(sourceOrderObservation)
            .where(eq(sourceOrderObservation.emailId, held!.id)),
        ).toEqual([]);
        expect(
          await q()
            .select({ state: runOperation.state })
            .from(runOperation)
            .where(
              and(
                eq(runOperation.runId, child!.id),
                eq(runOperation.operationId, operationId),
              ),
            ),
        ).not.toContainEqual({ state: "completed" });
        expect(
          (await readRunById(ctx.db, child!.id)).actionReasons?.restart,
        ).toBe(receiptControlRefusal);
        await expect(
          controlRun(ctx.db, ctx.actor, {
            action: "restart",
            runPublicId: parseShortcodeFor("run", child!.shortcode),
          }),
        ).rejects.toThrow(receiptControlRefusal);
        expect(dispatched()).toEqual([runId]);
      };
      const extract = {
        action: "prepare",
        input: {
          orders: [
            {
              vendorId: home.vendor.shortcode,
              extractionRevision: "synthetic",
              lineIds: ["mug", "tray"],
              extraction: {
                status: "ready",
                candidate: receiptCandidate(home.vendor.name),
              },
            },
          ],
        },
      } satisfies JsonObject;
      const extractionCall = {
        type: "toolCall" as const,
        name: "mcp__cubby__purchase_import",
        id: "prepare-once",
        arguments: extract,
      };
      attempts.bindCall(extractionCall);
      const preparedArgs = attempts.claimedCall(extractionCall)?.arguments;
      const source = attempts.source()!;
      const admission = {
        action: "admit" as const,
        generation,
        source: { ...source, evidenceVersion: source.evidenceVersion! },
        ...(await mailExtraction(extractionCall, source)),
        invocation: extractionCall.id,
        stage: "primary" as const,
      };
      attempts.reserve(extractionCall, admission);
      expect(await recordAttempt(admission)).toMatchObject({
        kind: "admitted",
      });
      const prepare = () =>
        call(
          "purchase_import",
          "prepare",
          preparedArgs!.input as JsonObject,
          extractionCall.id,
        );
      if (outcome === "cancel during prepare")
        return verifyCancellation(prepare, extractionCall.id);
      const prep = await prepare();
      const prepared = preparePurchaseImportOut.parse(prep.structuredOutput);
      await attempts.settlePreparation(
        extractionCall,
        prep,
        generation,
        recordAttempt,
      );
      expect(prepared.runId).toBe(child!.shortcode);

      const commit = receiptCommit(
        prepared,
        "Synthetic receipt identifies no Product variant",
      );
      const compact = {
        ...commit,
        resolutions: commit.resolutions.map(({ stableLineId, resolution }) => ({
          stableLineId,
          resolution,
        })),
      };
      if (outcome === "cancel during commit") {
        loseCommitAnswer = false;
        return verifyCancellation(
          async () =>
            cubbyToolResult(
              await invoke("purchase_import", {
                action: "commit",
                input: commit,
                _runExecution: {
                  operationId: "commit-once",
                  runId,
                  generation,
                },
              }),
            ),
          "commit-once",
        );
      }
      const result = await call(
        "purchase_import",
        "commit",
        compact,
        "commit-once",
      );
      expect(loseCommitAnswer).toBe(false);
      expect(result.structuredOutput).toMatchObject({
        receiptRepair: { status: "import_verified", runId: child!.shortcode },
      });
      expect(
        (await call("purchase_import", "commit", compact, "commit-once"))
          .structuredOutput,
      ).toEqual(result.structuredOutput);
      expect(
        (
          await call("purchase_import_read", "operation_status", {
            operationId: "commit-once",
          })
        ).structuredOutput,
      ).toMatchObject({ state: "completed", operationId: "commit-once" });

      const [settled] = await q()
        .select()
        .from(run)
        .where(eq(run.id, child!.id));
      expect(settled).toMatchObject({
        status: "completed",
        coordinatorStartedAt: null,
      });
      const [linked] = await q()
        .select()
        .from(shipment)
        .where(eq(shipment.id, target.id));
      expect(linked?.purchaseId).toBeTruthy();
      const [retained] = await q()
        .select()
        .from(email)
        .where(eq(email.mailboxId, mailboxId));
      expect(retained).toMatchObject({
        runId: child!.id,
        status: "completed",
        ledgerPartyId: mailboxOwner.ledgerPartyId,
      });
      expect(
        await q()
          .select()
          .from(sourceOrderObservation)
          .where(eq(sourceOrderObservation.emailId, retained!.id)),
      ).toMatchObject([{ ledgerPartyId: home.party.id }]);
      expect(dispatched()).toEqual([runId]);
      const verifyRevocation = async () => {
        await share(false);
        await expect(
          invoke("purchase_import", {
            action: "commit",
            input: commit,
            _runExecution: { operationId: "commit-once", runId, generation },
          }),
        ).rejects.toThrow(/original is unavailable/);
      };
      if (shared) await verifyRevocation();
    },
  );
});
