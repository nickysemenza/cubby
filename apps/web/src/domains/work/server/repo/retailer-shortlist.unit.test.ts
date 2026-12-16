import { retailerShortlistInput } from "@cubby/schemas/retailer-capture";
import { testShortcode } from "@cubby/schemas/testing";
import { fromPartial } from "@total-typescript/shoehorn";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import type { Database } from "~/server/db/database";
import * as repositoryAccess from "~/server/db/repository-access.boundary";
import * as dataQualityHydrate from "~/server/generic/data-quality/repo/hydrate";

import { readRetailerShortlist } from "./retailer-shortlist";

const execute = vi.fn();
let loadQuality: ReturnType<typeof vi.spyOn>;

const db = fromPartial<Database>({});
const dialect = new PgDialect();
const account = (key: string) => testShortcode("vendorAccount", key);
const purchase = (key: string) => testShortcode("purchase", key);
const row = (
  key: string,
  accountCode: string | null,
  amountMinor: string,
  purchaseUuid: string,
) => ({
  vendorUuid: "10000000-0000-4000-8000-000000000001",
  vendorShortcode: testShortcode("vendor", "shortlist"),
  vendorName: "Synthetic retailer",
  website: null,
  ordersListUrl: "https://example.com/orders",
  orderEvidence: "online_account",
  purchaseUuid,
  source: "Order observation",
  purchaseShortcode: purchase(key),
  purchaseDate: "2026-11-30",
  amountMinor,
  orderNumber: key,
  description: null,
  accountCode,
  memberName: accountCode ? "Synthetic member" : null,
  lastAttemptAt: "2026-11-30T17:00:00.000Z",
  extractionStatus: "needs_review",
  hasDocument: false,
});

beforeEach(() => {
  execute.mockReset().mockResolvedValue({ rows: [] });
  vi.spyOn(repositoryAccess, "repositoryQueries").mockReturnValue(
    fromPartial({ execute }),
  );
  loadQuality = vi
    .spyOn(dataQualityHydrate, "loadPageDataQualities")
    .mockResolvedValue(new Map());
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Engineering retailer shortlist", () => {
  it("filters only the latest observation before proof and amount reads", async () => {
    await readRetailerShortlist(
      db,
      retailerShortlistInput.parse({ lane: "engineering" }),
    );
    const query = dialect.sqlToQuery(execute.mock.calls[0]?.[0] as SQL);
    expect(query.sql).toMatch(/extraction_candidates AS MATERIALIZED/u);
    expect(query.sql).toMatch(
      /WHERE o\."purchaseId" = p\.id AND o\."vendorId" = p\."vendorId"\s+ORDER BY o\."createdAt" DESC, o\.id DESC\s+LIMIT 1\s+\) latest ON latest\.status IN/u,
    );
    expect(query.sql).toMatch(
      /FROM extraction_candidates candidate JOIN "Purchase" p/u,
    );
    expect(query.sql).toMatch(/proof\.confirmed AND NOT proof\.conflicting/u);
    expect(query.sql).toMatch(/ORDER BY d\.at DESC,d\.id DESC LIMIT 1/u);
    expect(query.params).toEqual(
      expect.arrayContaining(["needs_review", "unreadable"]),
    );
    expect(query.sql).not.toMatch(/array_agg\(o\.extraction/u);
    expect(query.sql).toMatch(
      /"amountMinor"::text AS "amountMinor"[\s\S]*ORDER BY "purchaseDate" DESC NULLS LAST, "amountMinor" DESC/u,
    );
  });

  it("keeps both page offsets and all eligible session totals", async () => {
    const uuid = (n: number) => `20000000-0000-4000-8000-00000000000${n}`;
    // Model PostgreSQL's same-date ordering by the text amount alias.
    execute.mockResolvedValue({
      rows: [
        row("nine", account("a"), "900", uuid(1)),
        row("eighty", account("b"), "8000", uuid(2)),
        row("ten", account("a"), "1000", uuid(3)),
      ],
    });
    const input = retailerShortlistInput.parse({
      lane: "engineering",
      limit: 1,
      offset: 1,
      ordersPerRetailer: 1,
      orderOffset: 1,
    });
    const page = await readRetailerShortlist(db, input);
    expect(page).toMatchObject({
      totalRetailers: 1,
      totalSessions: 2,
      totalOpenPurchases: 3,
      totalOpenAmount: 99,
    });
    expect(page.retailers).toMatchObject([
      {
        account: { id: account("a") },
        openPurchaseCount: 2,
        openTotalAmount: 19,
        purchases: [
          { purchaseId: purchase("ten"), blocker: "review_extraction" },
        ],
      },
    ]);
    expect(loadQuality).toHaveBeenLastCalledWith(db, "purchase", [uuid(3)]);
    const emptyChild = await readRetailerShortlist(db, {
      ...input,
      orderOffset: 2,
    });
    expect(emptyChild.retailers).toMatchObject([
      { openPurchaseCount: 2, purchases: [] },
    ]);
    const emptyParent = await readRetailerShortlist(db, {
      ...input,
      offset: 2,
    });
    expect(emptyParent).toMatchObject({ totalSessions: 2, retailers: [] });
  });
});
