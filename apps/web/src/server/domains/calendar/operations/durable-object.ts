import type { DurableObjectState } from "@cloudflare/workers-types";
import { userId, type UserId } from "@cubby/schemas/identifiers";
import { sha256Hex } from "@cubby/shared/sha256";

import { quietHoursEnd } from "~/lib/household-date";
import { httpRouteTemplate } from "~/lib/http-route-template";
import { runWithExecutionCtx, withCfEnv } from "~/server/cf-env";
import { recordDatabaseWrite } from "~/server/db/freshness/client";
import { SqlDurableObject } from "~/server/durable-sql-object";
import { withInvocationTrace } from "~/server/observability/tracing";
import { withTrace } from "~/server/observability/tracing";

import {
  CalDavError,
  type CalDavBackend,
  type CalDavWrite,
} from "../repo/caldav-types";
import {
  createCalendarFeedToken,
  etagMatches,
  inspectCalendarDocument,
  UID_DOMAIN,
  type CalendarFeedReadResult,
  type CalendarFeedDurableObjectRpc,
} from "../repo/contracts";
import { CalendarSqlStore } from "../repo/sql-store";
import { authenticateCalendar } from "../service/caldav-auth";
import type { IcsFeed } from "../service/ics";

type WriteResponse = Awaited<ReturnType<CalDavBackend["write"]>>;

const DIRTY_DELAY_MS = 2_000;

export class CalendarFeedDurableObject
  extends SqlDurableObject
  implements CalendarFeedDurableObjectRpc
{
  private readonly store: CalendarSqlStore;
  private publicationTail: Promise<void> = Promise.resolve();
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.store = new CalendarSqlStore(ctx.storage);
    ctx.blockConcurrencyWhile(() =>
      withTrace("caldav.initialize", async () => {
        await this.store.migrate();
        const meta = this.store.meta();
        if (!meta.generation && env.APP_ORIGIN)
          await this.markDirty("initialize", env.APP_ORIGIN);
        else if (meta.dirtyReason && meta.origin) await this.armDirtyAlarm();
        // Clean cutover: old subscription credentials and documents are disposable.
        await ctx.storage.delete([
          "calendar:meta",
          "calendar:dirty",
          "calendar:feed:meals",
          "calendar:feed:tasks",
          "calendar:feed:all",
        ]);
      }),
    );
  }
  async fetch(request: Request) {
    return withTrace("caldav.request", async (span) => {
      const url = new URL(request.url);
      span.setAttributes({
        "http.request.method": request.method,
        "http.route": httpRouteTemplate(url.pathname),
      });
      const origin = new URL(request.url).origin;
      const backend: CalDavBackend = {
        authenticate: (authorization) =>
          withTrace("caldav.authenticate", async (authSpan) => {
            const actor = await authenticateCalendar(this.store, authorization);
            authSpan.setAttribute("cubby.auth.authenticated", actor !== null);
            return actor;
          }),
        ready: () => this.store.meta().generation > 0,
        list: (collection, range) => this.store.list(collection, range),
        get: (collection, filename) => this.store.get(collection, filename),
        write: (input) =>
          this.serializePublication(() => this.write(input, origin)),
      };
      const { createCalDavHandler } = await withTrace(
        "caldav.importHandler",
        () => import("../service/caldav-http"),
      );
      const response = await withTrace("caldav.response", () =>
        createCalDavHandler(backend)(request),
      );
      span.setAttribute("http.response.status_code", response.status);
      return response;
    });
  }
  async getToken() {
    return this.store.meta().token;
  }
  async getCalendarCredential(owner: UserId) {
    const value = this.store.credential(userId.parse(owner));
    return {
      configured: Boolean(value),
      username: value?.username ?? "",
      createdAt: value?.createdAt ?? null,
    };
  }
  async rotateCalendarCredential(owner: UserId, origin: string) {
    const id = userId.parse(owner);
    const existing = this.store.credential(id);
    const username =
      existing?.username ?? `calendar-${crypto.randomUUID().slice(0, 8)}`;
    const password = createCalendarFeedToken();
    const createdAt = new Date().toISOString();
    this.store.setCredential({
      owner: id,
      username,
      hash: await sha256Hex(password),
      createdAt,
    });
    await this.markDirty("credential-created", origin);
    return { username, password, createdAt };
  }
  async revokeCalendarCredential(owner: UserId) {
    this.store.revokeCredential(userId.parse(owner));
  }
  async inspect(origin: string) {
    const meta = this.store.meta();
    const alarm = await this.ctx.storage.getAlarm();
    return {
      schemaVersion: 1 as const,
      inspectedAt: new Date().toISOString(),
      runtime: "durable-object" as const,
      origin,
      object: {
        id: this.ctx.id.toString(),
        jurisdiction: this.ctx.id.jurisdiction ?? null,
      },
      tokenConfigured: Boolean(meta.token),
      snapshot: meta.generation
        ? { revision: meta.generation, generatedAt: meta.generatedAt }
        : null,
      dirty: meta.dirtyReason
        ? { reason: meta.dirtyReason, sequence: meta.dirtySequence }
        : null,
      alarmAt: alarm === null ? null : new Date(alarm).toISOString(),
      feeds: {
        meals: inspectCalendarDocument(this.store.document("meals")),
        tasks: inspectCalendarDocument(this.store.document("tasks")),
        all: inspectCalendarDocument(this.store.document("all")),
      },
      caldav: {
        ready: meta.generation > 0,
        counts: this.store.counts(),
        uncertainWrites: this.store
          .uncertainWrites()
          .map(
            ({ entity: _entity, uid: _uid, auditId: _auditId, ...marker }) =>
              marker,
          ),
        refreshFailedAt: meta.refreshFailedAt,
      },
    };
  }
  async rotate(origin: string) {
    return this.serializePublication(async () => {
      try {
        await this.refresh(origin, "rotate");
      } catch (error) {
        throw new Error(
          "Calendar could not refresh. Try again shortly; existing connections are unchanged.",
          { cause: error },
        );
      }
      const token = createCalendarFeedToken();
      this.store.setToken(token);
      return token;
    });
  }
  async read(
    token: string,
    feed: IcsFeed,
    ifNoneMatch: string | null,
  ): Promise<CalendarFeedReadResult> {
    if (token !== this.store.meta().token) return { result: "not_found" };
    const document = this.store.document(feed);
    if (!document) return { result: "unavailable" };
    return etagMatches(ifNoneMatch, document.etag)
      ? { result: "not_modified", ...document }
      : { result: "served", ...document };
  }
  async markDirty(reason: string, origin: string) {
    this.store.dirty(reason, origin);
    await this.armDirtyAlarm();
  }
  private async armDirtyAlarm() {
    const alarm = await this.ctx.storage.getAlarm();
    // An interrupted delivery can retain an expired alarm; dirty work must wake again.
    if (alarm === null || alarm <= Date.now())
      await this.ctx.storage.setAlarm(Date.now() + DIRTY_DELAY_MS);
  }
  async refreshNow(reason: string, origin: string) {
    return this.serializePublication(async () => {
      return this.refresh(origin, reason);
    });
  }
  async alarm() {
    return withInvocationTrace(
      "calendar.alarm",
      async () => {
        const meta = this.store.meta();
        // A cold-started alarm may have re-armed itself during construction.
        if (!meta.origin || !meta.dirtyReason) return;
        const morning = quietHoursEnd();
        if (
          morning &&
          !meta.refreshFailedAt &&
          !this.store.uncertainWrites().length &&
          !(await this.ctx.storage.get("publicationInProgress"))
        ) {
          await this.ctx.storage.setAlarm(morning);
          return;
        }
        try {
          await this.refreshNow(meta.dirtyReason ?? "reconcile", meta.origin);
        } catch (error) {
          await this.ctx.storage.setAlarm(Date.now() + 30_000);
          throw error;
        }
        if (this.store.meta().dirtyReason)
          await this.ctx.storage.setAlarm(Date.now() + DIRTY_DELAY_MS);
      },
      { "cubby.workload": "alarm" },
    );
  }
  private async withDatabase<T>(
    run: (db: import("~/server/db").Database) => Promise<T>,
    origin: string,
  ) {
    if (!this.env.HYPERDRIVE?.connectionString)
      throw new Error("Calendar PostgreSQL write backend is unavailable");
    const { db, withInvocationDb } = await import("~/server/db");
    return withCfEnv(this.env, () =>
      runWithExecutionCtx(
        { waitUntil: (task) => this.ctx.waitUntil(task) },
        () =>
          withInvocationDb(this.env.HYPERDRIVE.connectionString, () => run(db)),
        origin,
      ),
    );
  }
  private async refresh(origin: string, reason: string) {
    try {
      await this.ctx.storage.put("publicationInProgress", true);
      const result = await this.publishProjection(origin, reason);
      await this.ctx.storage.delete("publicationInProgress");
      return result;
    } catch (error) {
      this.store.refreshFailed();
      throw error;
    }
  }
  async verifyUncertainWrite(
    collection: import("../repo/caldav-types").CalDavCollection,
    filename: string,
    shortcode: string,
    startedAt: string,
    origin: string,
  ) {
    return this.serializePublication(async () => {
      const current = () =>
        this.store
          .uncertainWrites()
          .find(
            (marker) =>
              marker.collection === collection && marker.filename === filename,
          );
      const marker = current();
      if (
        !marker?.auditId ||
        marker.shortcode !== shortcode ||
        marker.startedAt !== startedAt
      )
        return false;
      const { hasCalDavCommitReceipt } =
        await import("~/server/domains/calendar/operations/calendar-caldav");
      if (
        !(await this.withDatabase(
          (db) =>
            hasCalDavCommitReceipt(db, {
              entity: marker.entity,
              shortcode,
              auditId: marker.auditId!,
            }),
          origin,
        ))
      )
        return false;
      // Publication remembers the DAV identity and clears only receipt-backed writes.
      await this.refresh(origin, "verified-write");
      return !current();
    });
  }
  async clearUncertainWrite(
    collection: import("../repo/caldav-types").CalDavCollection,
    filename: string,
  ) {
    return this.serializePublication(async () => {
      this.store.clearUncertainWrite(collection, filename);
    });
  }
  private async publishProjection(origin: string, reason: string) {
    const sequence = this.store.meta().dirtySequence;
    return withTrace(
      "calendar.feed.refresh",
      async () => {
        const generation = this.store.beginPublication();
        const snapshot = await this.withDatabase(async (db) => {
          const [
            { visitCalDavProjection, hasCalDavCommitReceipt },
            { buildCalendarSnapshot },
            { renderCalDavResource },
          ] = await Promise.all([
            import("~/server/domains/calendar/operations/calendar-caldav"),
            import("../service/snapshot"),
            import("../service/caldav-ics"),
          ]);
          const recovered = [];
          for (const marker of this.store.uncertainWrites()) {
            if (!marker.auditId || !marker.shortcode) continue;
            if (
              await hasCalDavCommitReceipt(db, {
                ...marker,
                auditId: marker.auditId,
                shortcode: marker.shortcode,
              })
            ) {
              if (
                !this.store.rememberIdentity({
                  ...marker,
                  shortcode: marker.shortcode,
                })
              )
                continue;
              recovered.push(marker);
            }
          }
          await visitCalDavProjection(db, async (projections) => {
            const resources = [];
            for (const projection of projections) {
              const resource = await renderCalDavResource(
                projection,
                this.store.identityFor(projection.id) ?? {
                  entity: projection.entity,
                  shortcode: projection.id,
                  filename: `${projection.id}.ics`,
                  uid: `${projection.id}@${UID_DOMAIN}`,
                },
                origin,
              );
              resources.push(resource);
            }
            this.store.stageResources(generation, resources);
          });
          const snapshot = await buildCalendarSnapshot(db, {
            origin,
            now: new Date(),
            revision: generation,
          });
          return { ...snapshot, recovered };
        }, origin);
        const revision = this.store.publish(
          generation,
          snapshot.documents,
          origin,
        );
        this.store.clearDirty(sequence);
        for (const marker of snapshot.recovered)
          this.store.clearUncertainWrite(marker.collection, marker.filename);
        return {
          generatedAt: snapshot.generatedAt,
          revision,
          counts: snapshot.counts,
        };
      },
      { "cubby.calendar.refresh_reason": reason },
    );
  }
  private async execute(write: CalDavWrite, origin: string) {
    return this.withDatabase(async (db) => {
      const { executeCalDavWrite } =
        await import("~/server/domains/calendar/operations/calendar-caldav");
      return executeCalDavWrite(db, write, async (receipt) => {
        this.store.prepareWriteReceipt(
          write.collection,
          write.filename,
          receipt,
        );
      });
    }, origin);
  }
  private async write(
    input: Parameters<CalDavBackend["write"]>[0],
    origin: string,
  ) {
    const entity = input.collection === "meals" ? "meal" : "task";
    if (
      this.store
        .uncertainWrites()
        .some(
          (marker) =>
            (marker.entity === entity && marker.filename === input.filename) ||
            marker.uid === input.event.uid,
        )
    )
      throw new CalDavError(
        503,
        "This event has an uncertain write. Check the record in Cubby, then clear the marker in Calendar state.",
      );
    const expected = this.store.get(input.collection, input.filename);
    this.checkWriteConditions(input, expected);
    if (!expected && this.store.identityAt(entity, input.filename))
      throw new CalDavError(
        403,
        "Calendar resource identity is reserved",
        "no-uid-conflict",
      );
    // No PostgreSQL invocation can have started when the binding is absent.
    if (!this.env.HYPERDRIVE?.connectionString)
      throw new CalDavError(
        503,
        "Calendar PostgreSQL write backend is unavailable",
      );
    await this.markDirty("caldav-write", origin);
    this.store.startWrite({
      entity,
      collection: input.collection,
      filename: input.filename,
      uid: input.event.uid,
      shortcode: expected?.projection.id ?? null,
      startedAt: new Date().toISOString(),
    });
    const write: CalDavWrite = {
      actorId: input.actorId,
      collection: input.collection,
      filename: input.filename,
      expected,
      event: input.event,
    };
    try {
      const result = await this.execute(write, origin).finally(() =>
        recordDatabaseWrite("caldav.write"),
      );
      const { renderCalDavResource } = await import("../service/caldav-ics");
      const resource = await renderCalDavResource(
        result.projection,
        {
          entity,
          shortcode: result.shortcode,
          filename: input.filename,
          uid: input.event.uid,
        },
        origin,
      );
      this.store.publishWrite(resource);
    } catch (error) {
      // New semantic writes cannot commit before their exact receipt is durable.
      // An audit-free task PUT is a verified no-op, so it needs no commit proof.
      if (
        !this.store
          .uncertainWrites()
          .some(
            (marker) =>
              marker.entity === entity &&
              marker.filename === input.filename &&
              marker.auditId,
          )
      )
        this.store.clearUncertainWrite(input.collection, input.filename);
      throw error;
    }
    const resource = this.store.get(input.collection, input.filename);
    const result: WriteResponse = { status: expected ? 204 : 201 };
    if (resource && resource.body === input.body) result.etag = resource.etag;
    return result;
  }
  private checkWriteConditions(
    input: Parameters<CalDavBackend["write"]>[0],
    expected: ReturnType<CalendarSqlStore["get"]>,
  ) {
    if (expected) {
      if (input.ifNoneMatch === "*")
        throw new CalDavError(412, "Calendar event already exists");
      if (!input.ifMatch) throw new CalDavError(428, "If-Match is required");
      const tags = input.ifMatch.split(",").map((value) => value.trim());
      // RFC 7232 §3.1: "*" matches any current representation, not just a
      // literal etag — same rule etagMatches already applies to If-None-Match.
      if (!tags.includes("*") && !tags.includes(expected.etag))
        throw new CalDavError(412, "Calendar event has changed");
      if (input.event.uid !== expected.uid)
        throw new CalDavError(403, "UID cannot change", "no-uid-conflict");
    } else {
      if (input.ifMatch)
        throw new CalDavError(412, "Calendar event no longer exists");
      if (input.ifNoneMatch !== "*")
        throw new CalDavError(428, "If-None-Match: * is required");
      if (this.store.byUid(input.event.uid))
        throw new CalDavError(403, "UID already exists", "no-uid-conflict");
    }
  }
  private async serializePublication<T>(run: () => Promise<T>) {
    const result = this.publicationTail.then(run, run);
    this.publicationTail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}
