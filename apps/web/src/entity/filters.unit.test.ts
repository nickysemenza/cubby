import { splitTypedList } from "@cubby/schemas/filter-sentinel-fields";
import {
  CURRENT_MEMBER_FILTER,
  UNRESOLVABLE_ENTITY_FILTER,
} from "@cubby/schemas/values/filter";
import { workQueueInput, workQueueList } from "@cubby/schemas/work-queue";
import { describe, expect, it } from "vite-plus/test";

import {
  compileFilterCodec,
  buildFiltersFromManifest,
  encodeFilters,
  FILTER_ALL,
  FILTER_ANY,
  FILTER_EXACT,
  FILTER_SUBTREE,
  FILTER_NONE,
  filterGetterFromColumnFilters,
  sectionExclusion,
  type FilterSpecCore,
  type FilterValue,
} from "./filters";

/** Reads from a plain record, mirroring `tableState.getColumnFilter`. */
const getter =
  (state: Record<string, FilterValue>) =>
  (columnId: string): FilterValue =>
    state[columnId];

describe("buildFiltersFromManifest", () => {
  it("parses a relation list's reasons, exclusions, Me and the Problem no-value choice", () => {
    const specs = workQueueList.specs;
    const filters = buildFiltersFromManifest(
      specs,
      getter({
        reason: ["product_category", "__not__:finding:sum_mismatch"],
        entity: [FILTER_NONE],
        owner: [CURRENT_MEMBER_FILTER],
      }),
    );
    expect(workQueueInput.parse(filters)).toMatchObject({
      reason: ["product_category"],
      reasonExclude: ["finding:sum_mismatch"],
      entityPresence: "none",
      owner: [CURRENT_MEMBER_FILTER],
    });
    expect(
      encodeFilters(specs, getter({ reason: ["__not__:product_category"] })),
    ).toMatchObject({ reason: undefined, reasonExclude: "product_category" });
    // Owner takes member shortcodes or Me, never free text.
    expect(workQueueInput.safeParse({ owner: ["anyone"] }).success).toBe(false);
    for (const spec of specs.filter((spec) => spec.kind === "multiselect"))
      expect(spec.exclude).toEqual({
        field: `${spec.columnId}Exclude`,
      });
  });
  it("renames a column to its server field, and omits what isn't set", () => {
    const specs: FilterSpecCore[] = [
      { columnId: "name", field: "nameFilter", kind: "text" },
      { columnId: "upc", field: "upcFilter", kind: "text" },
    ];
    expect(buildFiltersFromManifest(specs, getter({ name: "flour" }))).toEqual({
      nameFilter: "flour",
    });
  });

  it("defaults the server field to the column id", () => {
    const specs: FilterSpecCore[] = [
      { columnId: "trade", kind: "multiselect" },
    ];
    // A former single select: one value from a URL or saved view reads as a
    // one-element any-of list.
    expect(
      buildFiltersFromManifest(specs, getter({ trade: "drywall" })),
    ).toEqual({ trade: ["drywall"] });
  });

  it("treats an empty string as unset, not as a filter on ''", () => {
    const specs: FilterSpecCore[] = [
      { columnId: "trade", kind: "multiselect" },
    ];
    expect(buildFiltersFromManifest(specs, getter({ trade: "" }))).toEqual({});
  });

  it("parses booleans, and ignores values that are neither", () => {
    const specs: FilterSpecCore[] = [{ columnId: "future", kind: "boolean" }];
    expect(buildFiltersFromManifest(specs, getter({ future: "true" }))).toEqual(
      { future: true },
    );
    expect(
      buildFiltersFromManifest(specs, getter({ future: "false" })),
    ).toEqual({ future: false });
    expect(buildFiltersFromManifest(specs, getter({ future: "yes" }))).toEqual(
      {},
    );
  });

  it("brands entity ids", () => {
    const specs: FilterSpecCore[] = [
      {
        columnId: "project",
        field: "projectId",
        kind: "idMulti",
        brand: (v) => `branded:${v}`,
      },
    ];
    expect(
      buildFiltersFromManifest(specs, getter({ project: "proj_1" })),
    ).toEqual({ projectId: ["branded:proj_1"] });
  });

  it("keeps an invalid public entity reference non-widening", () => {
    const specs: FilterSpecCore[] = [
      {
        columnId: "ingredientId",
        kind: "idMulti",
        brand: (value) => {
          if (value !== "ING-C2YH") throw new Error("bad shortcode");
          return value;
        },
      },
    ];
    expect(
      buildFiltersFromManifest(specs, getter({ ingredientId: "invalid" })),
    ).toEqual({ ingredientId: [UNRESOLVABLE_ENTITY_FILTER] });
    expect(
      buildFiltersFromManifest(specs, getter({ ingredientId: "ING-C2YH" })),
    ).toEqual({ ingredientId: ["ING-C2YH"] });
  });

  it("expands a range preset into the pair of fields it owns", () => {
    const specs: FilterSpecCore[] = [
      {
        columnId: "date",
        kind: "range",
        expand: (v) => (v === "30d" ? { dateFrom: "A", dateTo: "B" } : {}),
      },
    ];
    expect(buildFiltersFromManifest(specs, getter({ date: "30d" }))).toEqual({
      dateFrom: "A",
      dateTo: "B",
    });
    expect(buildFiltersFromManifest(specs, getter({}))).toEqual({});
  });

  // Product tasks: the Tasks column's "Has open task" preset and the status
  // column both write `taskStatusFilter`; Open with Done means either.
  it("unions an any-of list two filters write", () => {
    const specs: FilterSpecCore[] = [
      {
        columnId: "taskStatus",
        field: "taskStatusFilter",
        kind: "multiselect",
      },
      {
        columnId: "tasks",
        kind: "range",
        expand: (v) =>
          v === "open" ? { taskStatusFilter: ["not_started", "blocked"] } : {},
      },
    ];
    expect(
      buildFiltersFromManifest(
        specs,
        getter({ taskStatus: ["done"], tasks: "open" }),
      ),
    ).toEqual({ taskStatusFilter: ["done", "not_started", "blocked"] });
  });

  it("sets a date range's bounds from a from..to value, keeping tokens for the server", () => {
    const specs: FilterSpecCore[] = [
      {
        columnId: "dueDate",
        kind: "range",
        range: { from: "dueFrom", to: "dueTo" },
        expand: (v) => (v === "none" ? { duePresenceFilter: "none" } : {}),
      },
    ];
    const build = (dueDate: string) =>
      buildFiltersFromManifest(specs, getter({ dueDate }));
    expect(build("..@today-1d")).toEqual({ dueTo: "@today-1d" });
    expect(build("2026-01-01..@today")).toEqual({
      dueFrom: "2026-01-01",
      dueTo: "@today",
    });
    expect(build("none")).toEqual({ duePresenceFilter: "none" });
  });

  describe("multi-valued kinds", () => {
    const specs: FilterSpecCore[] = [
      { columnId: "tags", field: "tagFilters", kind: "multiselect" },
    ];

    it("passes an array straight through", () => {
      expect(
        buildFiltersFromManifest(specs, getter({ tags: ["a", "b"] })),
      ).toEqual({ tagFilters: ["a", "b"] });
    });

    it("normalizes a scalar up into a one-element array", () => {
      // Load-bearing: a scalar "a" and an array ["a"] are the same filter but
      // produce different React Query keys. Callers that build filters through
      // different paths must emit one shape or the cache splits.
      expect(buildFiltersFromManifest(specs, getter({ tags: "a" }))).toEqual({
        tagFilters: ["a"],
      });
    });

    it("collapses an empty array to absent, never an empty IN ()", () => {
      expect(buildFiltersFromManifest(specs, getter({ tags: [] }))).toEqual({});
    });

    it("brands every id in a multi set", () => {
      const idSpecs: FilterSpecCore[] = [
        {
          columnId: "project",
          field: "projectId",
          kind: "idMulti",
          brand: (v) => `branded:${v}`,
        },
      ];
      expect(
        buildFiltersFromManifest(idSpecs, getter({ project: ["p1", "p2"] })),
      ).toEqual({ projectId: ["branded:p1", "branded:p2"] });
    });

    describe("nullable sentinels", () => {
      const specs: FilterSpecCore[] = [
        {
          columnId: "category",
          field: "categoryFilters",
          kind: "multiselect",
          nullable: { field: "categoryPresence", label: "Category" },
        },
      ];

      it("passes real values through untouched when no sentinel is selected", () => {
        expect(
          buildFiltersFromManifest(specs, getter({ category: ["a", "b"] })),
        ).toEqual({ categoryFilters: ["a", "b"] });
      });

      it("routes a lone __none__ to the nullable field as a presence filter", () => {
        expect(
          buildFiltersFromManifest(specs, getter({ category: [FILTER_NONE] })),
        ).toEqual({ categoryPresence: "none" });
      });

      it("routes a lone __any__ to the nullable field as a presence filter", () => {
        expect(
          buildFiltersFromManifest(specs, getter({ category: [FILTER_ANY] })),
        ).toEqual({ categoryPresence: "has" });
      });

      it("keeps both the values and the presence field when one sentinel rides along with real values", () => {
        expect(
          buildFiltersFromManifest(
            specs,
            getter({ category: ["a", FILTER_NONE] }),
          ),
        ).toEqual({ categoryFilters: ["a"], categoryPresence: "none" });
      });

      it("drops the constraint entirely when both sentinels are selected", () => {
        // IS NULL OR IS NOT NULL is every row, so selecting both sentinels
        // means no constraint at all -- not a filter matching everything.
        expect(
          buildFiltersFromManifest(
            specs,
            getter({ category: [FILTER_ANY, FILTER_NONE] }),
          ),
        ).toEqual({});
      });

      it("still drops the constraint when values ride along with both sentinels", () => {
        // The OR swallows any value selection sitting next to it, so this
        // must produce no filter at all, not `{ categoryFilters: ["a"] }`.
        expect(
          buildFiltersFromManifest(
            specs,
            getter({ category: ["a", FILTER_ANY, FILTER_NONE] }),
          ),
        ).toEqual({});
      });

      it("never brands a sentinel, only the real ids alongside it", () => {
        const idSpecs: FilterSpecCore[] = [
          {
            columnId: "project",
            field: "projectId",
            kind: "idMulti",
            // A brand that would visibly mangle a sentinel if it slipped
            // through unpartitioned.
            brand: (v) => `branded:${v}`,
            nullable: { field: "projectPresence", label: "Project" },
          },
        ];
        expect(
          buildFiltersFromManifest(
            idSpecs,
            getter({ project: ["p1", FILTER_NONE] }),
          ),
        ).toEqual({
          projectId: ["branded:p1"],
          projectPresence: "none",
        });
      });

      it("normalizes a bare sentinel scalar into the presence patch", () => {
        // Same load-bearing scalar-to-array normalization as the plain
        // multiselect case above -- a nullable filter's stored state can
        // still arrive as a scalar string, and `many()` must fold it into a
        // one-element array before partitioning so it produces the same
        // patch as the array form (React Query key stability).
        expect(
          buildFiltersFromManifest(specs, getter({ category: FILTER_NONE })),
        ).toEqual({ categoryPresence: "none" });
      });

      it("leaves sentinel-shaped strings as ordinary values when the spec isn't nullable", () => {
        const plainSpecs: FilterSpecCore[] = [
          { columnId: "tags", field: "tagFilters", kind: "multiselect" },
        ];
        expect(
          buildFiltersFromManifest(plainSpecs, getter({ tags: [FILTER_NONE] })),
        ).toEqual({ tagFilters: [FILTER_NONE] });
      });
    });
  });

  describe("mode tokens", () => {
    const specs: FilterSpecCore[] = [
      {
        columnId: "tags",
        field: "tagFilters",
        kind: "multiselect",
        match: { field: "tagsMatch" },
      },
      {
        columnId: "parent",
        field: "parentId",
        kind: "idMulti",
        subtree: "includeSubCategories",
      },
      {
        columnId: "owner",
        kind: "idMulti",
        currentMember: true,
        brand: (value) => `branded:${value}`,
      },
    ];

    it("sends Match all only beside picked values", () => {
      expect(
        buildFiltersFromManifest(
          specs,
          getter({ tags: ["winter", "wool", FILTER_ALL] }),
        ),
      ).toEqual({ tagFilters: ["winter", "wool"], tagsMatch: "all" });
      expect(
        buildFiltersFromManifest(specs, getter({ tags: [FILTER_ALL] })),
      ).toEqual({});
    });

    it("sends an Include sub-… toggle only when it is off", () => {
      expect(
        buildFiltersFromManifest(specs, getter({ parent: ["SCAT-4K7M"] })),
      ).toEqual({ parentId: ["SCAT-4K7M"] });
      expect(
        buildFiltersFromManifest(
          specs,
          getter({ parent: ["SCAT-4K7M", FILTER_EXACT] }),
        ),
      ).toEqual({ parentId: ["SCAT-4K7M"], includeSubCategories: false });
      const parent: FilterSpecCore = {
        columnId: "parent",
        kind: "idMulti",
        subtree: "includeSubCategories",
        exclude: { field: "parentExclude" },
      };
      expect(
        sectionExclusion(
          { ...parent, nullable: { field: "parentPresence", label: "parent" } },
          { key: FILTER_NONE },
          [FILTER_NONE],
        ),
      ).toMatchObject({
        values: [FILTER_NONE, `__not__:${FILTER_NONE}`],
        reason: null,
      });
      const nullable = {
        ...parent,
        nullable: { field: "parentPresence", label: "parent" },
        brand: (value: string) => `branded:${value}`,
      };
      const excluded = [
        FILTER_NONE,
        `__not__:${FILTER_NONE}`,
        "__not__:SCAT-4K7M",
      ];
      expect(
        buildFiltersFromManifest([nullable], getter({ parent: excluded })),
      ).toEqual({
        parentPresence: "none",
        parentExclude: [FILTER_NONE, "branded:SCAT-4K7M"],
      });
      const codec = compileFilterCodec([nullable]);
      expect(codec.decode(codec.encode(getter({ parent: excluded })))).toEqual([
        { id: "parent", value: excluded },
      ]);
      expect(
        sectionExclusion(parent, { key: "SCAT-4K7M", subtree: false }, []),
      ).toEqual({ values: ["__not__:SCAT-4K7M", FILTER_EXACT], reason: null });
      expect(
        sectionExclusion(parent, { key: "SCAT-4K7M", subtree: false }, [
          "SCAT-8P2N",
        ]),
      ).toMatchObject({
        values: null,
        reason: expect.stringContaining("would alter an existing filter"),
      });
      expect(
        sectionExclusion(parent, { key: "SCAT-4K7M", subtree: true }, [
          "SCAT-8P2N",
          FILTER_EXACT,
        ]),
      ).toMatchObject({
        values: null,
        reason: expect.stringContaining("would alter an existing filter"),
      });
    });

    it("keeps @me unbranded only where the descriptor declares it", () => {
      expect(
        buildFiltersFromManifest(specs, getter({ owner: ["@me", "LP-4K7M"] })),
      ).toEqual({ owner: ["@me", "branded:LP-4K7M"] });
      expect(
        buildFiltersFromManifest(specs, getter({ parent: ["@me"] })),
      ).toEqual({ parentId: ["@me"] });
    });
  });

  it("merges every spec into one object", () => {
    const specs: FilterSpecCore[] = [
      { columnId: "name", field: "search", kind: "text" },
      { columnId: "trade", kind: "multiselect" },
      { columnId: "future", kind: "boolean" },
      {
        columnId: "date",
        kind: "range",
        expand: () => ({ dateFrom: "2026-01-01", dateTo: "2026-12-31" }),
      },
    ];
    expect(
      buildFiltersFromManifest(
        specs,
        getter({
          name: "tile",
          trade: ["drywall", "electrical"],
          future: "false",
          date: "ytd",
        }),
      ),
    ).toEqual({
      search: "tile",
      trade: ["drywall", "electrical"],
      future: false,
      dateFrom: "2026-01-01",
      dateTo: "2026-12-31",
    });
  });
});

describe("value lists in the URL", () => {
  const specs = [
    { columnId: "tags", field: "tagFilters", kind: "multiselect" },
  ] as const satisfies readonly FilterSpecCore[];

  it("keeps a picked value containing a comma whole through URL and reload", () => {
    // The tag `quick, easy` once reached the server as two tags.
    const codec = compileFilterCodec(specs);
    const picked = ["quick, easy", "dinner"];
    const url = codec.encode((columnId) =>
      columnId === "tags" ? picked : undefined,
    );
    const reloaded = codec.decode(url);
    expect(reloaded).toEqual([{ id: "tags", value: picked }]);
    expect(
      buildFiltersFromManifest(specs, filterGetterFromColumnFilters(reloaded)),
    ).toEqual({ tagFilters: picked });
    expect(buildFiltersFromManifest(specs, () => picked)).toEqual({
      tagFilters: picked,
    });
  });

  it("still splits an unescaped link and typed entry on every comma", () => {
    expect(compileFilterCodec(specs).decode({ tags: "a, b" })).toEqual([
      { id: "tags", value: ["a", "b"] },
    ]);
    expect(splitTypedList("ext-a, ext-b,")).toEqual(["ext-a", "ext-b"]);
  });

  it("keeps a backslash literal unless it escapes a comma or backslash", () => {
    // A bookmark from before escaping (`?tags=path%5Calpha`) once decoded to
    // `pathalpha`, and URL sync rewrote it.
    const codec = compileFilterCodec(specs);
    expect(codec.decode({ tags: "path\\alpha,trailing\\" })).toEqual([
      { id: "tags", value: ["path\\alpha", "trailing\\"] },
    ]);
    const picked = ["path\\alpha", "a\\,b"];
    const url = codec.encode((columnId) =>
      columnId === "tags" ? picked : undefined,
    );
    expect(codec.decode(url)).toEqual([{ id: "tags", value: picked }]);
  });
});

describe("filter aliases", () => {
  const specs = [
    { columnId: "parentTaskId", kind: "idMulti" },
    {
      columnId: "relatedParentTaskId",
      urlKey: "parentTask",
      field: "parentTaskId",
      kind: "idMulti",
      aliasOf: "parentTaskId",
    },
  ] as const satisfies readonly FilterSpecCore[];

  it("decodes an alias into its canonical state and writes the canonical key", () => {
    const codec = compileFilterCodec(specs);
    expect(codec.decode({ parentTask: "TSK-AAAA" })).toEqual([
      { id: "parentTaskId", value: ["TSK-AAAA"] },
    ]);
    expect(
      codec.encode((columnId) =>
        columnId === "parentTaskId" ? ["TSK-BBBB"] : undefined,
      ),
    ).toEqual({ parentTaskId: "TSK-BBBB", parentTask: undefined });
    expect(
      buildFiltersFromManifest(specs, (columnId) =>
        columnId === "parentTaskId" ? ["TSK-BBBB"] : ["TSK-AAAA"],
      ),
    ).toEqual({ parentTaskId: ["TSK-BBBB"] });
  });
});

describe("compileFilterCodec", () => {
  it("folds an Include sub-… toggle's URL key into its filter's state", () => {
    const codec = compileFilterCodec([
      { columnId: "parent", kind: "idMulti", subtree: "includeSubCategories" },
      { columnId: "includeSubCategories", kind: "boolean" },
    ]);
    expect(codec.keys).toEqual(["parent", "includeSubCategories"]);
    const search = { parent: "SCAT-4K7M", includeSubCategories: "false" };
    expect(codec.decode(search)).toEqual([
      { id: "parent", value: ["SCAT-4K7M", FILTER_EXACT] },
    ]);
    expect(
      codec.encode((columnId) =>
        columnId === "parent" ? ["SCAT-4K7M", FILTER_EXACT] : undefined,
      ),
    ).toEqual({ parent: "SCAT-4K7M", includeSubCategories: "false" });
    const exactSpecs = [
      {
        columnId: "parent",
        kind: "idMulti",
        subtree: "includeSubCategories",
        subtreeDefault: false,
      },
      { columnId: "includeSubCategories", kind: "boolean" },
    ] as const;
    const exactCodec = compileFilterCodec(exactSpecs);
    expect(exactCodec.decode({ parent: "SCAT-4K7M" })).toEqual([
      { id: "parent", value: ["SCAT-4K7M"] },
    ]);
    const expanded = [{ id: "parent", value: ["SCAT-4K7M", FILTER_SUBTREE] }];
    expect(
      exactCodec.decode({ parent: "SCAT-4K7M", includeSubCategories: "true" }),
    ).toEqual(expanded);
    expect(exactCodec.encode(filterGetterFromColumnFilters(expanded))).toEqual({
      parent: "SCAT-4K7M",
      includeSubCategories: "true",
    });
    expect(
      buildFiltersFromManifest(
        exactSpecs,
        filterGetterFromColumnFilters(expanded),
      ),
    ).toEqual({ parent: ["SCAT-4K7M"], includeSubCategories: true });
    expect(
      buildFiltersFromManifest(exactSpecs, getter({ parent: ["SCAT-4K7M"] })),
    ).toEqual({ parent: ["SCAT-4K7M"] });
    const independent = [
      { columnId: "parent", kind: "idMulti", subtree: "includeSubCategories" },
      {
        columnId: "related",
        kind: "idMulti",
        subtree: "relatedIncludeDescendants",
        subtreeDefault: false,
      },
    ] as const;
    const mixedModes = [
      { id: "parent", value: ["SCAT-4K7M", FILTER_EXACT] },
      { id: "related", value: ["SCAT-8P2N", FILTER_SUBTREE] },
    ];
    const independentCodec = compileFilterCodec(independent);
    const encoded = independentCodec.encode(
      filterGetterFromColumnFilters(mixedModes),
    );
    expect(encoded).toEqual({
      parent: "SCAT-4K7M",
      includeSubCategories: "false",
      related: "SCAT-8P2N",
      relatedIncludeDescendants: "true",
    });
    expect(independentCodec.decode(encoded)).toEqual(mixedModes);
    expect(
      encodeFilters(
        [
          independent[0],
          { ...independent[1], subtree: "includeSubCategories" },
        ],
        getter({ parent: ["SCAT-4K7M", FILTER_EXACT], related: ["SCAT-8P2N"] }),
      ),
    ).toMatchObject({ includeSubCategories: "false" });
  });

  it("keeps a folded toggle when its standalone descriptor is also encoded", () => {
    // Link builders encode the full descriptor list, companion included.
    expect(
      encodeFilters(
        [
          {
            columnId: "parent",
            kind: "idMulti",
            subtree: "includeSubCategories",
          },
          { columnId: "includeSubCategories", kind: "boolean" },
        ],
        (columnId) =>
          columnId === "parent" ? ["SCAT-4K7M", FILTER_EXACT] : undefined,
      ),
    ).toEqual({ parent: "SCAT-4K7M", includeSubCategories: "false" });
  });

  const specs = [
    { columnId: "name", kind: "text" },
    { columnId: "trade", kind: "multiselect" },
    { columnId: "scope", kind: "text", urlKey: "in" },
  ] as const satisfies readonly FilterSpecCore[];

  it("round-trips every spec through one key set, urlKey included", () => {
    const codec = compileFilterCodec(specs);
    expect(codec.keys).toEqual(["name", "trade", "in"]);
    const search = { name: "saw", trade: "drywall,electrical", in: "LOC-4K7M" };
    const decoded = codec.decode(search);
    expect(decoded).toEqual([
      { id: "name", value: "saw" },
      { id: "trade", value: ["drywall", "electrical"] },
      { id: "scope", value: "LOC-4K7M" },
    ]);
    expect(codec.encode(filterGetterFromColumnFilters(decoded))).toEqual(
      search,
    );
  });
});
