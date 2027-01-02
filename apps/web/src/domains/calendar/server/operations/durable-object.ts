import { timingSafeEqual } from "node:crypto";

import type { DurableObjectState } from "@cloudflare/workers-types";
import type { UserId } from "@cubby/schemas/identifiers";
import { sha256Hex } from "@cubby/schemas/values/sha256";

import { householdLocalDate, quietHoursEnd } from "~/lib/household-date";
import { httpRouteTemplate } from "~/lib/http-route-template";
import { runWithExecutionCtx, withCfEnv } from "~/server/cf-env";
import { SqlDurableObject } from "~/server/durable-sql-object";
import type {
  DurableSqlOperation,
  DurableSqlResult,
} from "~/server/durable-sql-rpc";
import { withWorkerInvocation } from "~/server/observability/isolate-activity";
import { withTrace } from "~/server/observability/tracing";

import type {
  CalDavBackend,
  CalDavCollection,
  CalDavIdentityScope,
  CalDavWrite,
  CalendarIdentity,
  CalendarProjection,
} from "../repo/caldav-types";
import type {
  CalendarFeedDurableObjectRpc,
  CalendarFeedReadResult,
} from "../repo/contracts";
import type { CalendarSqlStore } from "../repo/sql-store";
import type { CalDavHttpBackend } from "../service/caldav-http";
import type { IcsFeed } from "../service/ics";

type WriteResponse = Awaited<ReturnType<CalDavBackend["write"]>>;

type CalendarRuntime = {
  store: CalendarSqlStore;
  caldavTypes: typeof import("../repo/caldav-types");
  contracts: typeof import("../repo/contracts");
  authenticateCalendar: typeof import("../service/caldav-auth").authenticateCalendar;
  userId: typeof import("@cubby/schemas/identifiers").userId;
};

const DIRTY_DELAY_MS = 30_000;
const FAST_DIRTY_DELAY_MS = 2_000;

function dirtyDelayMs(reason: string): number {
  return reason === "caldav-write" ||
    reason === "initialize" ||
    reason === "credential-created"
    ? FAST_DIRTY_DELAY_MS
    : DIRTY_DELAY_MS;
}

export class CalendarFeedDurableObject
  extends SqlDurableObject
  implements CalendarFeedDurableObjectRpc
{
  private runtime?: Promise<CalendarRuntime>;
  private publicationTail: Promise<void> = Promise.resolve();
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(() =>
      withTrace("caldav.initialize", async () => {
        const { store } = await this.getRuntime();
        await store.migrate();
        const meta = store.meta();
        if (!meta.generation && env.APP_ORIGIN)
          await this.markDirty("initialize", env.APP_ORIGIN);
        else if (meta.dirtyReason && meta.origin)
          await this.armDirtyAlarm(dirtyDelayMs(meta.dirtyReason));
      }),
    );
  }
  private getRuntime(): Promise<CalendarRuntime> {
    this.runtime ??= Promise.all([
      import("../repo/sql-store"),
      import("../repo/caldav-types"),
      import("../repo/contracts"),
      import("../service/caldav-auth"),
      import("@cubby/schemas/identifiers"),
    ])
      .then(
        ([
          { CalendarSqlStore },
          caldavTypes,
          contracts,
          { authenticateCalendar },
          { userId },
        ]) => ({
          store: new CalendarSqlStore(this.ctx.storage),
          caldavTypes,
          contracts,
          authenticateCalendar,
          userId,
        }),
      )
      .catch((error) => {
        this.runtime = undefined;
        throw error;
      });
    return this.runtime;
  }
  /**
   * Operator SQL sees the schema only: `calendar_meta` and `caldav_credentials`
   * hold subscription tokens and credential hashes, so queries and writes are
   * refused.
   */
  override operatorSql(operation: DurableSqlOperation): DurableSqlResult {
    if (operation?.kind === "schema") return super.operatorSql(operation);
    return {
      ok: false,
      error: "Operator SQL queries are disabled on CalendarFeedDurableObject",
    };
  }
  async fetch(request: Request) {
    return withTrace("caldav.request", async (span) => {
      const { store, authenticateCalendar } = await this.getRuntime();
      const url = new URL(request.url);
      span.setAttributes({
        "http.request.method": request.method,
        "http.route": httpRouteTemplate(url.pathname),
      });
      const { origin } = url;
      const backend: CalDavHttpBackend = {
        authenticate: (authorization) =>
          withTrace("caldav.authenticate", async (authSpan) => {
            const actor = await authenticateCalendar(store, authorization);
            authSpan.setAttribute("cubby.auth.authenticated", actor !== null);
            return actor;
          }),
        ready: () => store.meta().generation > 0,
        ctag: () => store.ctag(),
        list: (collection, actorId, range) =>
          store.list(collection, actorId, range),
        listMetadata: (collection, actorId) =>
          store.listMetadata(collection, actorId),
        get: (collection, filename, actorId) =>
          store.get(collection, filename, actorId),
        getMetadata: (collection, filename, actorId) =>
          store.getMetadata(collection, filename, actorId),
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
    const { store } = await this.getRuntime();
    return store.meta().token;
  }
  async getCalendarCredential(owner: UserId) {
    const { store, userId } = await this.getRuntime();
    const value = store.credential(userId.parse(owner));
    return {
      configured: Boolean(value),
      username: value?.username ?? "",
      createdAt: value?.createdAt ?? null,
    };
  }
  async rotateCalendarCredential(owner: UserId, origin: string) {
    const { store, userId, contracts } = await this.getRuntime();
    const id = userId.parse(owner);
    const existing = store.credential(id);
    const username =
      existing?.username ?? `calendar-${crypto.randomUUID().slice(0, 8)}`;
    const password = contracts.createCalendarFeedToken();
    const createdAt = new Date().toISOString();
    store.setCredential({
      owner: id,
      username,
      hash: await sha256Hex(password),
      createdAt,
    });
    await this.markDirty("credential-created", origin);
    return { username, password, createdAt };
  }
  async revokeCalendarCredential(owner: UserId) {
    const { store, userId } = await this.getRuntime();
    store.revokeCredential(userId.parse(owner));
  }
  async inspect(origin: string) {
    const { store, contracts } = await this.getRuntime();
    const meta = store.meta();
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
        ? {
            revision: meta.generation,
            changeSeq: meta.changeSeq,
            generatedAt: meta.generatedAt,
          }
        : null,
      dirty: meta.dirtyReason
        ? { reason: meta.dirtyReason, sequence: meta.dirtySequence }
        : null,
      alarmAt: alarm === null ? null : new Date(alarm).toISOString(),
      feeds: {
        meals: contracts.inspectCalendarDocument(store.document("meals")),
        tasks: contracts.inspectCalendarDocument(store.document("tasks")),
        all: contracts.inspectCalendarDocument(store.document("all")),
      },
      caldav: {
        ready: meta.generation > 0,
        counts: store.counts(),
        uncertainWrites: store
          .uncertainWrites()
          .map(
            ({
              scope: _scope,
              entity: _entity,
              uid: _uid,
              auditId: _auditId,
              ...marker
            }) => marker,
          ),
        refreshFailedAt: meta.refreshFailedAt,
      },
    };
  }
  async rotate(origin: string) {
    return this.serializePublication(async () => {
      const { store, contracts } = await this.getRuntime();
      try {
        await this.refresh(origin, "rotate");
      } catch (error) {
        throw new Error(
          "Calendar could not refresh. Try again shortly; existing connections are unchanged.",
          { cause: error },
        );
      }
      const token = contracts.createCalendarFeedToken();
      store.setToken(token);
      return token;
    });
  }
  async read(
    token: string,
    feed: IcsFeed,
    ifNoneMatch: string | null,
  ): Promise<CalendarFeedReadResult> {
    const { store, contracts } = await this.getRuntime();
    const stored = store.meta().token;
    if (!stored || !token) return { result: "not_found" };
    const [actualHash, expectedHash] = await Promise.all([
      sha256Hex(token),
      sha256Hex(stored),
    ]);
    const valid = timingSafeEqual(
      new TextEncoder().encode(actualHash),
      new TextEncoder().encode(expectedHash),
    );
    if (!valid) return { result: "not_found" };
    const document = store.document(feed);
    if (!document) return { result: "unavailable" };
    return contracts.etagMatches(ifNoneMatch, document.etag)
      ? {
          result: "not_modified",
          etag: document.etag,
          generatedAt: document.generatedAt,
          revision: document.revision,
          itemCount: document.itemCount,
        }
      : { result: "served", ...document };
  }
  async markDirty(reason: string, origin: string) {
    const { store } = await this.getRuntime();
    store.dirty(reason, origin);
    await this.armDirtyAlarm(dirtyDelayMs(reason));
  }
  private async armDirtyAlarm(delayMs: number) {
    const now = Date.now();
    const target = now + delayMs;
    const alarm = await this.ctx.storage.getAlarm();
    // An interrupted delivery can retain an expired alarm; dirty work must wake
    // again, and fast writes (e.g. caldav-write) pull a slower alarm forward
    // without disturbing quiet-hours deferrals for background mutations.
    const pullForward =
      delayMs < DIRTY_DELAY_MS && alarm !== null && alarm > target;
    if (alarm === null || alarm <= now || pullForward)
      await this.ctx.storage.setAlarm(target);
  }
  refreshNow(reason: string, origin: string) {
    return this.serializePublication(() => this.refresh(origin, reason));
  }
  async alarm() {
    return withWorkerInvocation(
      "calendar.alarm",
      async () => {
        const { store } = await this.getRuntime();
        const meta = store.meta();
        // A cold-started alarm may have re-armed itself during construction.
        if (!meta.origin || !meta.dirtyReason) return;
        const morning = quietHoursEnd();
        if (
          morning &&
          !meta.refreshFailedAt &&
          !store.uncertainWrites().length &&
          !(await this.ctx.storage.get("publicationInProgress"))
        ) {
          await this.ctx.storage.setAlarm(morning);
          return;
        }
        try {
          await this.refreshNow(meta.dirtyReason, meta.origin);
        } catch (error) {
          await this.ctx.storage.setAlarm(Date.now() + 30_000);
          throw error;
        }
        const remainingReason = store.meta().dirtyReason;
        if (remainingReason)
          await this.armDirtyAlarm(dirtyDelayMs(remainingReason));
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
    const { store } = await this.getRuntime();
    try {
      await this.ctx.storage.put("publicationInProgress", true);
      const result = await this.publishProjection(origin, reason);
      await this.ctx.storage.delete("publicationInProgress");
      return result;
    } catch (error) {
      store.refreshFailed();
      throw error;
    }
  }
  async verifyUncertainWrite(
    collection: CalDavCollection,
    filename: string,
    shortcode: string,
    startedAt: string,
    origin: string,
  ) {
    return this.serializePublication(async () => {
      const { store } = await this.getRuntime();
      const current = () =>
        store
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
        await import("~/domains/calendar/server/operations/calendar-caldav");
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
  async clearUncertainWrite(collection: CalDavCollection, filename: string) {
    return this.serializePublication(async () => {
      const { store } = await this.getRuntime();
      store.clearUncertainWrite(collection, filename);
    });
  }
  private async publishProjection(origin: string, reason: string) {
    const runtime = await this.getRuntime();
    const { store } = runtime;
    const sequence = store.meta().dirtySequence;
    return withTrace(
      "calendar.feed.refresh",
      async () => {
        const generation = store.beginPublication();
        const snapshot = await this.withDatabase(async (db) => {
          const [
            { visitCalDavProjection, hasCalDavCommitReceipt },
            { buildCalendarSnapshot },
            { renderCalDavResources },
          ] = await Promise.all([
            import("~/domains/calendar/server/operations/calendar-caldav"),
            import("../service/snapshot"),
            import("../service/caldav-ics"),
          ]);
          const recovered = [];
          for (const marker of store.uncertainWrites()) {
            if (!marker.auditId || !marker.shortcode) continue;
            if (
              await hasCalDavCommitReceipt(db, {
                ...marker,
                auditId: marker.auditId,
                shortcode: marker.shortcode,
              })
            ) {
              if (
                !store.rememberIdentity({
                  ...marker,
                  shortcode: marker.shortcode,
                })
              )
                continue;
              recovered.push(marker);
            }
          }
          const today = householdLocalDate(new Date());
          await visitCalDavProjection(
            db,
            async (projections) => {
              const resources = [];
              for (const projection of projections)
                resources.push(
                  ...(await renderCalDavResources(
                    projection,
                    (scope) => this.identityFor(runtime, scope, projection),
                    origin,
                    today,
                  )),
                );
              store.stageResources(generation, resources);
            },
            today,
          );
          const snapshot = await buildCalendarSnapshot(db, {
            origin,
            now: new Date(),
            revision: generation,
          });
          return { ...snapshot, recovered };
        }, origin);
        const revision = store.publish(generation, snapshot.documents, origin);
        store.clearDirty(sequence);
        for (const marker of snapshot.recovered)
          store.clearUncertainWrite(marker.collection, marker.filename);
        return {
          generatedAt: snapshot.generatedAt,
          revision,
          counts: snapshot.counts,
        };
      },
      { "cubby.calendar.refresh_reason": reason },
    );
  }
  /** A remembered client identity, else Cubby's deterministic one for the scope. */
  private identityFor(
    runtime: CalendarRuntime,
    scope: CalDavIdentityScope,
    projection: CalendarProjection,
  ): CalendarIdentity {
    return (
      runtime.store.identityFor(scope, projection.id) ??
      runtime.caldavTypes.defaultCalDavIdentity(scope, projection)
    );
  }
  private async execute(write: CalDavWrite, origin: string) {
    const { store } = await this.getRuntime();
    return this.withDatabase(async (db) => {
      const { executeCalDavWrite } =
        await import("~/domains/calendar/server/operations/calendar-caldav");
      return executeCalDavWrite(db, write, {
        prepareReceipt: async (receipt) => {
          store.prepareWriteReceipt(write.collection, write.filename, receipt);
        },
      });
    }, origin);
  }
  private async write(
    request: Parameters<CalDavBackend["write"]>[0],
    origin: string,
  ) {
    const runtime = await this.getRuntime();
    const {
      store,
      caldavTypes: { CALDAV_COLLECTION_SPEC, CalDavError },
    } = runtime;
    const { entity, scope } = CALDAV_COLLECTION_SPEC[request.collection];
    const expected = store.get(
      request.collection,
      request.filename,
      request.actorId,
    );
    if (
      store
        .uncertainWrites()
        .some(
          (marker) =>
            (marker.scope === scope &&
              marker.entity === entity &&
              marker.filename === request.filename) ||
            marker.uid === request.input.uid ||
            (marker.shortcode !== null &&
              marker.shortcode === expected?.projection.id),
        )
    )
      throw new CalDavError(
        503,
        "This event has an uncertain write. Check the record in Cubby, then clear the marker in Calendar state.",
      );
    this.checkWriteConditions(runtime, request, expected);
    if (!expected && store.identityAt(scope, entity, request.filename))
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
    store.startWrite({
      scope,
      entity,
      collection: request.collection,
      filename: request.filename,
      uid: request.input.uid,
      shortcode: expected?.projection.id ?? null,
      startedAt: new Date().toISOString(),
    });
    const write: CalDavWrite = {
      actorId: request.actorId,
      collection: request.collection,
      filename: request.filename,
      expected,
      input: request.input,
    };
    try {
      const result = await this.execute(write, origin);
      const { renderCalDavResources } = await import("../service/caldav-ics");
      const written: CalendarIdentity = {
        scope,
        entity,
        shortcode: result.shortcode,
        filename: request.filename,
        uid: request.input.uid,
      };
      const resources = await renderCalDavResources(
        result.projection,
        (placement) =>
          placement === scope
            ? written
            : this.identityFor(runtime, placement, result.projection),
        origin,
        householdLocalDate(new Date()),
      );
      store.publishWrite(
        { collection: request.collection, identity: written },
        resources,
      );
    } catch (error) {
      // New semantic writes cannot commit before their exact receipt is durable.
      // An audit-free task PUT is a verified no-op, so it needs no commit proof.
      if (
        !store
          .uncertainWrites()
          .some(
            (marker) =>
              marker.scope === scope &&
              marker.entity === entity &&
              marker.filename === request.filename &&
              marker.auditId,
          )
      )
        store.clearUncertainWrite(request.collection, request.filename);
      throw error;
    }
    const resource = store.get(
      request.collection,
      request.filename,
      request.actorId,
    );
    const result: WriteResponse = { status: expected ? 204 : 201 };
    if (resource && resource.body === request.body) result.etag = resource.etag;
    return result;
  }
  private checkWriteConditions(
    runtime: CalendarRuntime,
    request: Parameters<CalDavBackend["write"]>[0],
    expected: ReturnType<CalendarSqlStore["get"]>,
  ) {
    const {
      store,
      caldavTypes: { CalDavError },
    } = runtime;
    if (expected) {
      if (request.ifNoneMatch === "*")
        throw new CalDavError(412, "Calendar event already exists");
      if (!request.ifMatch) throw new CalDavError(428, "If-Match is required");
      const tags = request.ifMatch.split(",").map((value) => value.trim());
      // RFC 7232 §3.1: "*" matches any current representation, not just a
      // literal etag — same rule etagMatches already applies to If-None-Match.
      if (!tags.includes("*") && !tags.includes(expected.etag))
        throw new CalDavError(412, "Calendar event has changed");
      if (request.input.uid !== expected.uid)
        throw new CalDavError(403, "UID cannot change", "no-uid-conflict");
    } else {
      if (request.ifMatch)
        throw new CalDavError(412, "Calendar event no longer exists");
      if (request.ifNoneMatch !== "*")
        throw new CalDavError(428, "If-None-Match: * is required");
      if (store.byUid(request.input.uid))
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
