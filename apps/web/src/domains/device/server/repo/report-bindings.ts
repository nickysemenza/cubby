import { and, eq, isNull } from "drizzle-orm";

import { getDb } from "~/server/db/helpers/core";
import { deviceInstall, healthConnection } from "~/server/db/schema";
import { reportBuilder } from "~/server/generic/entity-report/repo/dependency";
import { isDirectMember } from "~/server/lib/member-actor";

export const reportBindings = {
  "deviceInstall.operator": reportBuilder(async (db, code, viewer, actor) => {
    if (!isDirectMember(actor)) return [];
    const owner = await viewer();
    if (!owner) return [];
    const [session] = await getDb(db)
      .select({
        checks: healthConnection.checks,
        connectedAt: healthConnection.connectedAt,
      })
      .from(healthConnection)
      .innerJoin(
        deviceInstall,
        eq(healthConnection.installId, deviceInstall.id),
      )
      .where(
        and(
          eq(deviceInstall.shortcode, code),
          eq(healthConnection.memberId, owner.id),
          isNull(healthConnection.revokedAt),
        ),
      );
    if (!session) return [];
    const checks = session.checks ?? [];
    const errors = checks.some((row) => row.state === "failed");
    const stale =
      checks.length === 0
        ? Date.now() - session.connectedAt.getTime() > 86400000
        : checks.some((row) => {
            if (!row.checkedAt) return true;
            const parsed = Date.parse(row.checkedAt);
            return !Number.isFinite(parsed) || Date.now() - parsed > 86400000;
          });
    const message = errors
      ? "Some Apple Health reads failed"
      : stale
        ? "Apple Health may be out of date"
        : checks.length
          ? "Apple Health checked recently"
          : "Waiting for first Apple Health sync";
    return {
      blocks: [
        {
          kind: "stats",
          title: "Apple Health",
          figures: [
            {
              label: "Sync",
              value: null,
              format: "text",
              text: message,
              icon: "sync",
            },
          ],
        },
      ],
      operator: {
        health: errors ? "error" : stale ? "warning" : "ok",
        summary: message,
        sentryUrl: null,
        cloudflareUrl: null,
        durationMs: null,
        runId: null,
      },
    };
  }),
};
