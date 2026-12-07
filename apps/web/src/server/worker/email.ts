import { createLogger } from "@cubby/worker-tracing";

import { withCfEnv } from "~/server/cf-env";
import type { Database } from "~/server/db";
import type {
  InboundEmailIngestionResult,
  VerifiedInboundEnvelope,
} from "~/server/domains/mail/service/inbound-email";
import { isMaintenanceMode } from "~/server/http/maintenance";
import { withInvocationTrace } from "~/server/observability/tracing";

import { withInvocationDbOperationMetric } from "./db-operation-metric";
import { TELEMETRY_SCHEMA_VERSION } from "./response-headers";

const emailLog = createLogger("cf-email");

/** Structural subset of Cloudflare `ForwardableEmailMessage` consumed by the handler. */
export interface InboundEmailMessage {
  readonly from: string;
  readonly to: string;
  readonly raw: ReadableStream<Uint8Array>;
  readonly headers: Headers;
  readonly rawSize: number;
  setReject(reason: string): void;
}

export type EmailInvocationPorts = {
  withDb?: <T>(connectionString: string, work: () => Promise<T>) => Promise<T>;
  ingest?: (
    database: Database,
    input: { rawBytes: Uint8Array; envelope: VerifiedInboundEnvelope },
  ) => Promise<InboundEmailIngestionResult>;
  recordWrite?: (source: "kernel") => Promise<void>;
};

export async function handleEmailInvocation(
  message: InboundEmailMessage,
  env: Env,
  _ctx: { waitUntil(promise: Promise<unknown>): void },
): Promise<void> {
  await runEmailInvocation(message, env);
}

export async function runEmailInvocation(
  message: InboundEmailMessage,
  env: Env,
  ports: EmailInvocationPorts = {},
): Promise<void> {
  return withCfEnv(env, () =>
    withInvocationTrace(
      "cf.email",
      async (span) => {
        if (isMaintenanceMode(env)) {
          span.setAttributes({
            "cubby.email.outcome": "rejected",
            "cubby.email.reject_code": "maintenance",
          });
          emailLog.warn("Rejected inbound email: maintenance mode");
          message.setReject(
            "Inbox is temporarily unavailable for maintenance.",
          );
          return;
        }

        // Fail-closed spam, recipient, sender, Return-Path, SPF/DKIM, and size gate
        // BEFORE reading the body stream, parsing MIME, or waking Neon/Hyperdrive.
        const {
          INBOUND_EMAIL_MAX_RAW_BYTES,
          readBoundedStream,
          verifyInboundEnvelope,
        } = await import("~/server/domains/mail/policy/inbound-email");
        const verified = verifyInboundEnvelope({
          from: message.from,
          to: message.to,
          rawSize: message.rawSize,
          headers: message.headers,
          configuredInbox: env.INBOUND_EMAIL_ADDRESS,
          allowedSendersRaw: env.INBOUND_EMAIL_ALLOWED_SENDERS,
        });
        if (!verified.ok) {
          span.setAttributes({
            "cubby.email.outcome": "rejected",
            "cubby.email.reject_code": verified.code,
          });
          emailLog.warn("Rejected inbound email before database access", {
            code: verified.code,
          });
          message.setReject(verified.reason);
          return;
        }

        const rawBytes = await readBoundedStream(
          message.raw,
          INBOUND_EMAIL_MAX_RAW_BYTES,
        );
        if (!rawBytes || rawBytes.byteLength === 0) {
          const code = !rawBytes ? "message_too_large" : "empty_body";
          span.setAttributes({
            "cubby.email.outcome": "rejected",
            "cubby.email.reject_code": code,
          });
          emailLog.warn("Rejected inbound email after bounded stream read", {
            code,
          });
          message.setReject(
            !rawBytes
              ? "Message exceeds maximum allowed size."
              : "Message body is empty.",
          );
          return;
        }

        // Defer database, MIME parser, and ingestion modules until an authorized message passes.
        const { db, withInvocationDb } = await import("~/server/db");
        const runWithDb = ports.withDb ?? withInvocationDb;
        const ingest =
          ports.ingest ??
          (await import("~/server/domains/mail/service/inbound-email"))
            .ingestVerifiedInboundEmail;
        const recordWrite =
          ports.recordWrite ??
          (await import("~/server/db/freshness/client")).recordDatabaseWrite;

        const result = await withInvocationDbOperationMetric(
          env,
          { route: "email:inbound", workload: "email" },
          () =>
            runWithDb(env.HYPERDRIVE_BACKGROUND.connectionString, () =>
              ingest(db, { rawBytes, envelope: verified }),
            ),
        );

        if (result.outcome === "rejected") {
          span.setAttributes({
            "cubby.email.outcome": "rejected",
            "cubby.email.reject_code": "member_not_found",
          });
          emailLog.warn("Rejected inbound email: member resolution failed");
          message.setReject(result.reason);
          return;
        }

        if (result.outcome === "duplicate") {
          span.setAttributes({
            "cubby.email.outcome": "duplicate",
            ...(result.tag ? { "cubby.email.tag": result.tag } : {}),
          });
          return;
        }

        await recordWrite("kernel");
        span.setAttributes({
          "cubby.email.outcome": "ingested",
          "cubby.email.tag_route": result.tagRoute,
          "cubby.email.attachments": result.attachmentCount,
          "cubby.email.attachments_uploaded": result.uploadedAttachmentCount,
          "cubby.email.attachments_skipped": result.skippedAttachmentCount,
          "cubby.email.purchase_import_admitted": result.purchaseImportAdmitted,
          ...(result.tag ? { "cubby.email.tag": result.tag } : {}),
        });
      },
      {
        "cubby.workload": "email",
        "service.version": env.CF_VERSION_METADATA?.id ?? "unknown",
        "cubby.telemetry.schema_version": TELEMETRY_SCHEMA_VERSION,
      },
    ),
  );
}
