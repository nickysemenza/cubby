import type { DataType } from "@cubby/schemas/usda-food";
import Database from "better-sqlite3";
import { describe, expect, it } from "vite-plus/test";

import { toFtsFallbackQuery, toFtsQuery } from "./fts-query";
import {
  dataTypePriorityCase,
  foodSourceTierCase,
  matchQualityBindings,
  matchQualityCase,
} from "./search-sql";

interface TestFood {
  fdc_id: number;
  data_type: DataType;
  description: string;
  brand_name?: string;
  brand_owner?: string;
}

function createSearchDb(foods: readonly TestFood[]) {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE food (
      fdc_id INTEGER PRIMARY KEY,
      data_type TEXT NOT NULL,
      description TEXT NOT NULL
    );
    CREATE VIRTUAL TABLE food_search USING fts5(
      description, brand_name, brand_owner,
      content = '', tokenize = 'unicode61 remove_diacritics 1'
    );
    INSERT INTO food_search (food_search, rank) VALUES ('rank', 'bm25(1.0, 0.3, 0.3)');
  `);
  const insertFood = db.prepare(
    "INSERT INTO food (fdc_id, data_type, description) VALUES (?, ?, ?)",
  );
  const insertFts = db.prepare(
    "INSERT INTO food_search (rowid, description, brand_name, brand_owner) VALUES (?, ?, ?, ?)",
  );
  for (const item of foods) {
    insertFood.run(item.fdc_id, item.data_type, item.description);
    insertFts.run(
      item.fdc_id,
      item.description,
      item.brand_name ?? "",
      item.brand_owner ?? "",
    );
  }
  return {
    search(query: string): TestFood[] {
      const run = (ftsQuery: string) => {
        if (!ftsQuery) return [];
        const order = `${matchQualityCase("f.description")}, ${foodSourceTierCase("f.data_type")}, food_search.rank, LENGTH(f.description), ${dataTypePriorityCase("f.data_type")}, f.fdc_id`;
        const sql = `SELECT f.fdc_id, f.data_type, f.description FROM food_search JOIN food f ON f.fdc_id = food_search.rowid WHERE food_search MATCH ? ORDER BY ${order}`;
        return db
          .prepare(sql)
          .all(ftsQuery, ...matchQualityBindings(query.trim())) as TestFood[];
      };
      const primary = run(toFtsQuery(query));
      if (primary.length > 0) return primary;
      return run(toFtsFallbackQuery(query));
    },
    close() {
      db.close();
    },
  };
}

describe("USDA relevance search ranking", () => {
  it("ranks reference 'Garlic, raw' above branded 'GARLIC RAW SAUERKRAUT, GARLIC' and branded exact matches", () => {
    const db = createSearchDb([
      {
        fdc_id: 1904442,
        data_type: "branded_food",
        description: "GARLIC RAW SAUERKRAUT, GARLIC",
        brand_owner: "Synthetic Ferments",
      },
      {
        fdc_id: 1904999,
        data_type: "branded_food",
        description: "GARLIC RAW",
        brand_owner: "Synthetic Brand",
      },
      {
        fdc_id: 1104647,
        data_type: "foundation_food",
        description: "Garlic, raw",
      },
      {
        fdc_id: 169230,
        data_type: "sr_legacy_food",
        description: "Garlic, raw",
      },
    ]);
    try {
      const results = db.search("garlic raw");
      expect(results.map((r) => r.fdc_id)).toEqual([
        169230, 1104647, 1904999, 1904442,
      ]);
      // Comma-containing queries produce the same exact-match ranking.
      const commaResults = db.search("garlic, raw");
      expect(commaResults.map((r) => r.fdc_id)).toEqual([
        169230, 1104647, 1904999, 1904442,
      ]);
    } finally {
      db.close();
    }
  });

  it("prefers reference whole foods over noisy branded rows at the same match tier", () => {
    const db = createSearchDb([
      {
        fdc_id: 3001,
        data_type: "branded_food",
        description: "ORGANIC GARAM MASALA SPICE BLEND",
        brand_owner: "Synthetic Spice Co",
      },
      {
        fdc_id: 3002,
        data_type: "sr_legacy_food",
        description: "Spices, garam masala",
      },
      {
        fdc_id: 3003,
        data_type: "foundation_food",
        description: "Spices, garam masala, ground",
      },
    ]);
    try {
      const results = db.search("garam masala");
      expect(results.map((r) => r.fdc_id)).toEqual([3002, 3003, 3001]);
    } finally {
      db.close();
    }
  });

  it("keeps whole-word prefix matches above partial-word matches like Butterbur", () => {
    const db = createSearchDb([
      {
        fdc_id: 601,
        data_type: "sr_legacy_food",
        description: "Butterbur, canned",
      },
      {
        fdc_id: 602,
        data_type: "sr_legacy_food",
        description: "Butter, whipped, with salt",
      },
      {
        fdc_id: 603,
        data_type: "sr_legacy_food",
        description: "Butter",
      },
    ]);
    try {
      const results = db.search("butter");
      expect(results.map((r) => r.description)).toEqual([
        "Butter",
        "Butter, whipped, with salt",
        "Butterbur, canned",
      ]);
    } finally {
      db.close();
    }
  });

  it("surfaces brand-specific searches cleanly when matching brand name/owner", () => {
    const db = createSearchDb([
      {
        fdc_id: 4001,
        data_type: "sr_legacy_food",
        description: "Yogurt, Greek, plain, nonfat",
      },
      {
        fdc_id: 4002,
        data_type: "foundation_food",
        description: "Yogurt, Greek, plain, nonfat",
      },
      {
        fdc_id: 4003,
        data_type: "branded_food",
        description: "Total 0% Nonfat Greek Yogurt",
        brand_name: "Fage",
        brand_owner: "Fage USA Dairy Industry, Inc.",
      },
    ]);
    try {
      const results = db.search("Fage Total 0% Nonfat Greek Yogurt");
      expect(results.map((r) => r.fdc_id)).toEqual([4003]);
    } finally {
      db.close();
    }
  });

  it("matches exact tier when description has multiple spaces after a comma", () => {
    const db = createSearchDb([
      {
        fdc_id: 5001,
        data_type: "branded_food",
        description: "GARLIC RAW SAUERKRAUT",
      },
      {
        fdc_id: 5002,
        data_type: "foundation_food",
        description: "Garlic,  raw",
      },
    ]);
    try {
      const results = db.search("garlic raw");
      expect(results[0]?.fdc_id).toBe(5002);
    } finally {
      db.close();
    }
  });
});
