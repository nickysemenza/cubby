import { fromPartial } from "@total-typescript/shoehorn";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";

import {
  answerRequestColumns,
  requestIdentityOf,
  type AskEnvelope,
} from "./envelope";
import { readScopeHistory, retainedRequest } from "./scope-history";

const envelope = (input: unknown, outputRevision = "rev-1"): AskEnvelope => ({
  feature: "field-suggestion",
  producer: "model",
  tier: null,
  model: null,
  outputRevision,
  parameters: null,
  promptVersion: "1",
  input,
});

describe("Answer request identity", () => {
  it("carries the Ask envelope's request identity and output revision", () => {
    const asked = envelope({
      entity: "product",
      field: "brand",
      revision: { name: "Synthetic" },
    });
    expect(answerRequestColumns("field-suggestion", asked)).toEqual({
      requestIdentity: requestIdentityOf(asked),
      outputRevision: "rev-1",
      field: "brand",
      revision: { name: "Synthetic" },
    });
    // Producer policy is not part of the identity; the request is.
    const withFastTier: AskEnvelope = { ...asked, tier: "fast" };
    expect(requestIdentityOf(withFastTier)).toBe(requestIdentityOf(asked));
    expect(requestIdentityOf(envelope({ field: "color" }))).not.toBe(
      requestIdentityOf(asked),
    );
  });

  it("gives a legacy non-envelope input no output revision", () => {
    expect(answerRequestColumns("legacy", "raw text")).toEqual({
      requestIdentity: requestIdentityOf({
        feature: "legacy",
        input: "raw text",
      }),
      outputRevision: null,
      field: null,
      revision: null,
    });
  });
});

describe("scope history", () => {
  const fromAnswer = envelope({ field: "brand" });
  const fromAsk = envelope({ field: "color" }, "rev-2");
  const read = async () => {
    const statements: SQL[] = [];
    const history = await readScopeHistory(
      fromPartial({
        execute: async (statement: SQL) => {
          statements.push(statement);
          return {
            rows: [
              {
                key: "product:synthetic",
                basis: null,
                bindings: [],
                reconciledAt: null,
                hasOpenGap: false,
                decisionChanged: false,
                revisions: {},
                answered: [],
                requests: [
                  // The Ask is pruned; the Answer carries the request.
                  {
                    inputHash: "hash-answer",
                    envelope: null,
                    identity: requestIdentityOf(fromAnswer),
                    outputRevision: "rev-1",
                    pending: false,
                  },
                  // An Answer written before the columns reads its Ask.
                  {
                    inputHash: "hash-ask",
                    envelope: fromAsk,
                    identity: null,
                    outputRevision: "rev-2",
                    pending: false,
                  },
                  {
                    inputHash: "hash-unknown",
                    envelope: null,
                    identity: null,
                    outputRevision: "rev-3",
                    pending: false,
                  },
                ],
              },
            ],
          };
        },
      }),
      [{ kind: "fields", key: "product:synthetic" }],
    );
    return { history: history.get("product:synthetic"), statements };
  };

  it("matches retained requests by the Answer's identity, falling back to the Ask", async () => {
    const { history } = await read();
    expect(
      retainedRequest(history, envelope({ field: "brand" }, "rev-9")),
    ).toMatchObject({
      inputHash: "hash-answer",
      envelope: null,
      outputRevision: "rev-1",
    });
    expect(
      retainedRequest(history, envelope({ field: "color" })),
    ).toMatchObject({ inputHash: "hash-ask", outputRevision: "rev-2" });
    expect(history?.requests.map((request) => request.inputHash)).toEqual([
      "hash-answer",
      "hash-ask",
    ]);
  });

  it("reads an answered request's Ask only when its Answer lacks the identity", async () => {
    const { statements } = await read();
    const text = new PgDialect().sqlToQuery(statements[0]!).sql;
    expect(text).toContain(`'identity', result."requestIdentity"`);
    expect(text).toContain(
      `LEFT JOIN "Ask" a ON a."inputHash" = used.hash AND result."requestIdentity" IS NULL`,
    );
    expect(text).not.toMatch(
      /\n\s*JOIN "Ask" a ON a\."inputHash" = used\.hash/u,
    );
  });
});
