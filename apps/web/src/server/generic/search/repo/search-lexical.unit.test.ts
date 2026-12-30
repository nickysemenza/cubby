import { PgDialect } from "drizzle-orm/pg-core";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { env } from "~/env";

import { lexicalCandidatesSql, parseLexicalQuery } from "./search-lexical";

const words = (query: string) => {
  const parsed = parseLexicalQuery(query);
  return parsed && [parsed.words.join(" "), parsed.oneName];
};

describe("lexical query words", () => {
  it("keeps one-character terms", () => {
    expect(words("q")).toEqual(["q", false]);
    expect(words("Q.Wren c")).toEqual(["q wren c", false]);
  });

  it("drops stopwords only while two other words are left", () => {
    expect(words("the blue tarp")).toEqual(["blue tarp", false]);
    expect(words("the loom")).toEqual(["the loom", true]);
    expect(words("the")).toEqual(["the", true]);
    expect(words("kiehl's")).toEqual(["kiehl", false]);
  });

  it("has nothing to look for in punctuation", () => {
    expect(parseLexicalQuery(" -& ")).toBeUndefined();
  });
});

describe("candidate access", () => {
  afterEach(() => vi.restoreAllMocks());

  it("differs from development only in how rows of a kind are reached", () => {
    const render = (limit?: number) => {
      const query = parseLexicalQuery("blue shirt");
      if (!query) throw new Error("Expected words");
      const text = new PgDialect()
        .sqlToQuery(lexicalCandidatesSql(query, ["product"], limit))
        .sql.replaceAll(/\$\d+/gu, "?");
      const ranked = text.indexOf("direct AS MATERIALIZED");
      return { access: text.slice(0, ranked), ranking: text.slice(ranked) };
    };
    const basic = render(20);
    vi.spyOn(env, "LEXICAL_SEARCH_INDEX", "get").mockReturnValue("lakebase");
    const lakebase = render(20);
    expect(basic.access).not.toContain("bm25");
    expect(lakebase.access).toContain("name_hits");
    expect(lakebase.ranking).toBe(basic.ranking);
    // Ranked scans stop, so a search that pages never reads one.
    expect(render().access).not.toContain("LIMIT");
  });
});
