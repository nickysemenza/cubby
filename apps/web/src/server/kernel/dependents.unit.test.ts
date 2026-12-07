/**
 * Reverse discovery coverage (ADR 0029, "Shadow-mode rollout gate"): every
 * key family a registered reconciler's declaration lets it read is either
 * resolved by a dependents rule, stated as never read, or stated as
 * unresolved with a reason. A new family fails here until it is classified.
 */
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";

import type { Reconciler } from "./define";
import {
  declaredKeyFamilies,
  dependentRules,
  dependentsSql,
  familyCoverage,
} from "./dependents";
import { KERNEL_MODULES } from "./modules";
import { buildRegistry } from "./registry";

const dialect = new PgDialect();
const registry = buildRegistry(KERNEL_MODULES);
const reconcilers = [...registry.reconcilers.values()];
const SYNTHETIC_ID = "00000000-0000-4000-8000-000000000001";
const render = (reconciler: Reconciler, keys: readonly string[]) => {
  const query = dependentsSql(reconciler, keys);
  return query ? dialect.sqlToQuery(query) : null;
};

describe("reconciler dependents coverage", () => {
  it("registers every production reconciler with dependents", () => {
    expect(reconcilers.map((reconciler) => reconciler.scope).sort()).toEqual([
      "bankEvent",
      "emailState",
      "fields",
      "purchaseEvent",
      "shipment",
      "transferPair",
    ]);
    expect(reconcilers.filter((reconciler) => !reconciler.dependents)).toEqual(
      [],
    );
  });

  it.each(reconcilers.map((reconciler) => [reconciler.scope, reconciler]))(
    "%s classifies every declared key family",
    (_scope, reconciler) => {
      const missing = declaredKeyFamilies(reconciler).filter(
        (family) => familyCoverage(reconciler, family) === "missing",
      );
      expect(missing).toEqual([]);
    },
  );

  it.each(reconcilers.map((reconciler) => [reconciler.scope, reconciler]))(
    "%s renders every rule for a synthetic key of its family",
    (_scope, reconciler) => {
      // Every rule renders a read; none writes.
      const broken = dependentRules(reconciler).flatMap((rule) => {
        const key = rule.exact ? rule.family : `${rule.family}${SYNTHETIC_ID}`;
        const query = render(reconciler, [key]);
        return query &&
          /select/iu.test(query.sql) &&
          !/\b(insert|update|delete)\b/iu.test(query.sql)
          ? []
          : [rule.family];
      });
      expect(broken).toEqual([]);
    },
  );

  it("finds nothing for keys outside every family", () => {
    for (const reconciler of reconcilers)
      expect(render(reconciler, ["unrelated-family:synthetic"])).toBeNull();
  });
});

describe("kernel families", () => {
  const shipment = registry.reconcilers.get("shipment")!;

  it("resolves a scope's own decision and ownership keys to the scope", () => {
    const query = render(shipment, [
      "scope-decision:shipment:synthetic-scope",
      "owned:shipment:synthetic-scope",
    ])!;
    expect(query.params).toContain('{"synthetic-scope"}');
    expect(query.sql).toMatch(/unnest/iu);
  });

  it("resolves an owned record's row and decision through RecordKey", () => {
    const query = render(shipment, [
      `row:Shipment:${SYNTHETIC_ID}`,
      `decision:shipment:${SYNTHETIC_ID}`,
    ])!;
    expect(query.sql).toContain('"RecordKey"');
    expect(query.params).toEqual(
      expect.arrayContaining(["shipment", `{${SYNTHETIC_ID}}`]),
    );
  });

  it("ignores row keys whose id is not a uuid", () => {
    const query = render(shipment, ["row:Shipment:not-a-uuid"])!;
    expect(query.sql).toMatch(/where false/iu);
  });

  it("resolves a first Answer to the scopes that asked for it", () => {
    const query = render(shipment, ["answer:synthetic-hash"])!;
    expect(query.sql).toContain('"AskScope"');
    expect(query.params).toContain('{"synthetic-hash"}');
  });

  it("matches a class-wide drift approval exactly", () => {
    const purchase = registry.reconcilers.get("purchaseEvent")!;
    const classWide = render(purchase, ["decision:drift:purchaseEvent"])!;
    expect(classWide.sql).toMatch(/gaps <> '\[\]'/u);
    const keyed = render(purchase, [
      "decision:drift:purchaseEvent:order:vendor:synthetic",
    ])!;
    expect(keyed.sql).not.toMatch(/gaps <> '\[\]'/u);
  });
});

describe("domain families", () => {
  it("routes order keys to their purchaseEvent order scope", () => {
    const purchase = registry.reconcilers.get("purchaseEvent")!;
    const query = render(purchase, ["order:vendor:synthetic-vendor:SYN-1"])!;
    expect(query.params).toEqual(
      expect.arrayContaining(["order:", '{"vendor:synthetic-vendor:SYN-1"}']),
    );
  });

  it("routes order observations and identity tokens through the FactKey seam", () => {
    const purchase = registry.reconcilers.get("purchaseEvent")!;
    for (const key of [
      `row:SourceOrderObservation:${SYNTHETIC_ID}`,
      `binding:fact:orderObservation:${SYNTHETIC_ID}`,
      "order-identity:synthetic-vendor:SYN-2",
    ]) {
      const query = render(purchase, [key])!;
      expect(query.sql).toContain('"FactKey"');
      expect(query.params).toContain("orderObservation");
    }
  });

  it("routes an Email's predictions and original to its emailState scope", () => {
    const email = registry.reconcilers.get("emailState")!;
    expect(
      render(email, [`index:emailPrediction.email:${SYNTHETIC_ID}`])!.params,
    ).toContain(`{"${SYNTHETIC_ID}"}`);
    expect(render(email, [`row:OrderMail:${SYNTHETIC_ID}`])!.sql).toContain(
      '"orderMailId"',
    );
  });

  it("routes statement facts to their bankEvent occurrence scope", () => {
    const bank = registry.reconcilers.get("bankEvent")!;
    expect(render(bank, [`occurrence:${SYNTHETIC_ID}`])!.params).toContain(
      `{"${SYNTHETIC_ID}"}`,
    );
    expect(
      render(bank, [`row:SourceTransactionRecord:${SYNTHETIC_ID}`])!.sql,
    ).toContain('"occurrenceId"');
  });

  it("routes a fields record row to its `<entity>:<id>` scope", () => {
    const fields = registry.reconcilers.get("fields")!;
    const query = render(fields, [`row:Product:${SYNTHETIC_ID}`])!;
    expect(query.params).toContain("product:");
  });

  it("routes shipment and transfer facts to their own scopes", () => {
    expect(
      render(registry.reconcilers.get("shipment")!, ["shipment:synthetic"])!
        .params,
    ).toContain('{"synthetic"}');
    expect(
      render(registry.reconcilers.get("transferPair")!, [
        "transferPair:synthetic",
      ])!.params,
    ).toContain('{"synthetic"}');
  });
});
