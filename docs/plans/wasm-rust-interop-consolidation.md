# WASM, FFI, and Rust Consolidation Plan (2-PR Execution)

Detailed specification for optimizing Cubby's WASM and UniFFI interop, moving high-value TypeScript and Swift logic into Rust, fixing active Web vs. Swift drift, and upstreaming generic culinary code into `/Users/nicky/dev/ingredient-parser`.

## Execution Model and Team Split

Run with a team of Claude Opus (never fast mode) and Gemini 4 Neon, splitting independent slices in parallel and running cross-model review before merging each PR.

- **Pre-flight:** Check open PRs and active T3 threads in both `ingredient-parser` and `cubby` before editing so work does not collide.
- **2 PRs total:**
  1. **PR 1 (`/Users/nicky/dev/ingredient-parser`):** All upstream culinary, graph, serializer, and binary-size changes merged to `main` first.
  2. **PR 2 (`cubby`):** Bump `ingredient-parser` git rev in `Cargo.toml` to PR 1's merged commit, then land all Cubby WASM/FFI optimizations, TS and Swift moves to Rust, active drift fixes, and dead-code deletions in one PR.
- **Done means:** Both PRs merged to `main`, Cubby deployed to Cloudflare production, live endpoints/UI/Sentry/Cloudflare verified, and the Apple TestFlight workflow triggered on `main` (do not run a local Xcode Release build solely to verify CI).
- **Benchmark gates:** Measure before and after for `wasm-opt -Oz` vs. `-Os` (gzipped `.wasm` sizes and Worker CPU), `serde_json` string boundary vs. `serde_wasm_bindgen` on `cost_recipes` / `evaluate_availability` / `expand_recipe_needs` (keep the JSON boundary only where it clearly beats the noise floor), and `HashIndex.candidates` on synthetic 90k x 6k hashes. Record run counts, spread, and limiters.

---

## PR 1: `/Users/nicky/dev/ingredient-parser`

Prerequisite: fast-forward `/Users/nicky/dev/ingredient-parser` local `main` to `a74bc32e5a7a831f3704c66769bd369479815bdc` (or latest `origin/main`) before branching.

1. **Expose known unit aliases from `UNIT_MAPPINGS`:** Add `ingredient::unit::known_aliases_for_kinds(&[MeasureKind]) -> Vec<String>` derived directly from private `UNIT_MAPPINGS` (`ingredient-parser/src/unit/core.rs:204-286`) with plural round-trip verification, ordered longest-first, so Cubby deletes `SIZE_ALIAS_CANDIDATES`.
2. **Add `ingredient::parse_quantity(&str)`:** First-class inverse of `ingredient::util::format_quantity_ascii` supporting bare numbers, mixed numbers, and vulgar fractions without requiring a dummy trailing noun (`"{trimmed} x"`).
3. **Expose retail container vocabulary:** Add `Unit::is_retail_container(&self)` (and multipack-inner check if appropriate) backed by `ingredient-parser/src/parser/vocab.rs` (`NON_STANDARD_UNITS` / `CONTAINER_NOUNS`), removing Cubby's hardcoded `RETAIL_CONTAINERS` copy.
4. **Add graph implicit bridge resolution:** Expose `MeasureConversions::implicit_bridges(&[(Measure, Measure)])` (or equivalent helper using `mapping_graph_unit`), replacing Cubby's `cubbygraphnode{i}` sentinel injection and custom union-find.
5. **Fold USDA portion parenthetical stripping and FDC serving codes into `ingredient::unit`:** Update `parse_portion_label` (or add a dedicated USDA helper) to strip trailing clarifying parentheticals (`"large (7-1/4\" long)"` -> `"large"`, `"cup (4.86 large eggs)"` -> `"cup"`) and normalize USDA serving unit codes (`GM`/`GRM` -> `g`, `MLT`/`MC` -> `ml`, `OZ`/`oz` -> `oz`).
6. **Add multi-equivalent `yield_ratio` helper:** Expose generic `yield_ratio(yields, requested)` supporting `Unit::Batch` and range bounds without requiring callers to invent synthetic `"cubbybatch"` units.
7. **Fix `Measure::Display` for empty `Unit::Other("")`:** Suppress trailing space when unit string is empty so callers need no empty-unit workaround.
8. **Align `Measure` and `ParseNotes` serde/tsify wire shapes:** Ensure `WIngredient` in Cubby does not emit two different shapes for `Quantity`/`Measure` at the root vs. `items[i].quantity`, allowing Cubby to delete redundant `WQuantity*` mirror structs.
9. **Fix `cookbook::wasm` JS map serialization:** Use `serde_wasm_bindgen::Serializer::json_compatible()` (or `#[tsify(hashmap_as_object)]`) so `cookbook::wasm` emits plain JS objects instead of `Map`s, letting Cubby drop `toPlainJson` workarounds in `cookbook.worker.ts`.
10. **Trim WASM binary bloat:** Disable unused `regex` Unicode feature flags (`unicode-script`, `unicode-gencat`, `unicode-perl`, etc. where not required by tests/corpus) in `ingredient` and `cookbook` (`497 KB` in `recipebridge.wasm` and `455 KB` in `recipebridge_cookbook.wasm`). Audit `jiff` usage in `cookbook` (`120 KB`) and trim or replace if low-effort.

PR 1 verification: full `cargo test`, `cargo clippy --all-targets -- -D warnings`, corpus/regression checks, and `twiggy` size comparison.

---

## PR 2: `cubby`

Prerequisite: bump `ingredient`, `recipe-types`, `recipe-scraper`, and `cookbook` rev in `Cargo.toml` to PR 1's merged commit.

### A. WASM runtime, caching, tracing, and build pipeline

1. **Fix `CACHEABLE_METHODS` and `wasm-runtime.ts` / `wasm-execution.ts`:**
   - File: `apps/web/src/lib/wasm-runtime.ts`, `apps/web/src/lib/wasm-execution.ts`, `apps/web/src/lib/wasm-metrics.ts`.
   - Separate `ImmutableWasm` readonly typing from runtime caching so the 9 object-arg methods stop running `primitiveCacheKey` only to bail out; add lightweight tuple keys for small fixed-shape value calls (`format_amount`, `format_amount_labeled`).
   - Materialize a plain module object instead of a `Proxy` get trap.
   - Fast-path browser production (`!FLAGS.perfOverlay && !FLAGS.wasmSlowWarn`) to call raw bound WASM exports directly (no `performance.now()`, no closure/rest-args allocation).
   - On server, check `store?.getStore()?.metrics` before calling `performance.now()` or allocating closures.
2. **Compile out release `INFO` tracing spans:**
   - File: `crates/recipebridge/Cargo.toml`, `crates/recipebridge/src/lib.rs`.
   - Enable `tracing = { version = "0.1.44", features = ["release_max_level_warn"] }` so browser production stops allocating thousands of `INFO` spans and `performance.mark()` entries during `cost_recipes`.
3. **Delete dead exports and gate server-only modules out of browser WASM:**
   - Delete `crates/recipebridge/src/ai_usage.rs` and the `ai-usage` Cargo feature (zero callers in `apps/` or `packages/`).
   - Switch `parse_yield` in `crates/recipebridge/src/parse.rs:838` to `ingredient::parse_yield`, and gate `recipe-scraper` behind the `html` feature so browser WASM and `cubby-ffi` stop compiling `recipe-scraper`/`scraper`/`html5ever`/`url`.
   - Switch `parse_quantity` and `parse_amount` (`crates/recipebridge/src/parse.rs:781-807`) to upstream `ingredient::parse_quantity` / `ingredient::parse_amount` (using `default_parser()`, eliminating per-call `IngredientParser::new()` allocations).
   - Drop `#[wasm_bindgen]` from dead web formatters/helpers (`format_currency`, `format_count`, `format_currency_range`, `format_text`, `format_plain_date`, `parse_drift`) after migrating parity tests to native `cargo test` + golden vectors (keeping `cubby-ffi` exports intact).
   - Gate server-only modules/exports (`needs::expand_recipe_needs`, `availability::evaluate_availability`, `availability::convert_derived_needs`, `product_display_batch`, `conv_amounts_to_kind`, `detect_unit_mapping_islands`, `size_unit_aliases`, `format_number`, `product_code_search_terms`, `canonicalize_ingredient_name`, `is_table_header_line`, `parse_amount`) behind a `worker` feature so `packages/wasm/browser` drops them and their `serde_wasm_bindgen` monomorphizations.
   - Delete redundant `WQuantity*` mirror structs in `crates/recipebridge/src/parse.rs` once aligned with PR 1, plus `SIZE_ALIAS_CANDIDATES`, `cubbygraphnode{i}` sentinels, duplicate `cubbybatch` constants, and `RETAIL_CONTAINERS`.
4. **Configure `wasm-opt` and benchmark bulk JSON ABI:**
   - Add `[package.metadata.wasm-pack.profile.release]` `wasm-opt` config in `crates/recipebridge/Cargo.toml` and `crates/cookbook-wasm/Cargo.toml` (`-Oz` for browser/cookbook, benchmark `-Oz` vs. `-Os` for Worker, with `--enable-bulk-memory --enable-nontrapping-float-to-int`).
   - Benchmark `serde_json` string boundary vs. `serde_wasm_bindgen` on `cost_recipes`, `evaluate_availability`, and `expand_recipe_needs`; adopt the JSON string boundary where it wins cleanly on size and speed.
5. **Clean up `cookbook.worker.ts`:**
   - Files: `apps/web/src/domains/recipe/ui/cookbook-import/cookbook.worker.ts`, `cookbook-worker.ts`.
   - Remove redundant `toPlainJson` calls (all 8 in `cookbook.worker.ts` and 2 in `cookbook-worker.ts` once upstream `cookbook::wasm` emits plain JS objects).
   - Avoid extra `Uint8Array` copy in `copyToTransferableUint8Array` when `raw.byteOffset === 0 && raw.byteLength === raw.buffer.byteLength`.

### B. Batching and hot-loop fixes (Web + Worker + Swift)

1. **`detectors-ingredient.ts:98`:** Replace per-row `wasm.parse_ingredient` loop with batched `wasm.parse_ingredient_lines`.
2. **`conversion-coverage.ts:81-98` & `problems.service.ts:141-155`:** Replace 6 to 7 `conv_amount_to_kind` + `detect_unit_mapping_islands` calls with one `unit_graph_diagnostics` Rust export building `MeasureGraph` once.
3. **`conversion-dialog.tsx:125-133`:** Drop redundant `safeConvertAmount` calls and batch `conv_amount_explain_kinds` onto one graph build (16x -> 1x).
4. **`wasm.ts:9-15`:** Replace throwing `unitKindOrNull` with primitive `unit_kind(unit: &str) -> Option<String>`.
5. **`triage.ts:167-170,364-367`:** Move `strip_footer_lines(body: &str) -> String` into `crates/recipebridge/src/email.rs`.
6. **`availability.service.ts:134-156`:** Compute candidate shortfall cost inside `evaluate_availability` (or batch via `conv_amounts_to_kind`), eliminating per-product graph rebuilds.
7. **`ingredient-reparse.tsx:85` & `ingredient-resolver.service.ts:280-363`:** `useMemo` around `wasm.parse_ingredient(rawLine)` and request-scoped memoization for `normalize_ingredient_line` / `canonicalize_ingredient_name`.
8. **Swift FFI hot loops:**
   - Cache empty placeholder in `apps/apple/CubbyFeatures/Sources/CubbyRecordUI/EntityRowPresentation.swift` (stops 2 FFI calls per list fact).
   - Export batched `scale_and_format_amounts` in `cubby-ffi` for `apps/apple/CubbyKit/Sources/CubbyKit/FFI/RecipeScaling.swift:114-125` (~80 FFI calls per render -> 1).
   - Cache `IngredientParser.sizeUnitAliases` in a `static let` (`IngredientParser.swift:36-38`).
   - Wrap `CubbyFFI.NormalizedIsbn` instead of leaking it from `ScanCodes.normalizeISBN` (`IngredientParser.swift:66`).
   - Fix `AuditLogEntryOut.text(_:)` (`AuditEntryFolding.swift:109`) to only invoke `JSONEncoder` in the fallback branch.

### C. Moves from TypeScript and Swift into Rust + Active Drift Fixes

1. **Multi-currency source money, FX rate, and micro-dollar cost formatting:**
   - Move `packages/schemas/src/values/money.ts:67-190` (`currencyMinorDigits`, `formatSourceMoney`, `formatFxRate`) and micro-dollar machinery cost formatting into `crates/recipebridge/src/display_format.rs` and `crates/cubby-ffi/src/display.rs`.
   - Extend `packages/schemas/golden-vectors/display-format.json` to pin all currencies (`CHF`, `CNY`, `INR`, `USD`, `SGD`, `UYI`), inverted 4-sig-fig grouped FX rates, and micro-dollar formatting.
   - Replace `apps/apple/CubbyKit/Sources/CubbyKit/Format/SourceMoneyFormat.swift` and `FieldEnvelopePresentation.costLabel` with `CubbyFFI` calls (closing all 3 live money/FX drifts and removing per-call `NumberFormatter`). Keep web-shell TS mirror only where WASM must stay out of the initial client chunk, pinned by unit tests against the same golden vectors.
2. **Unified Worker image inspection (`inspect_image_bytes`):**
   - Consolidate `apps/web/src/domains/image/server/service/image-metadata.ts` (765 LOC binary TIFF/EXIF/HEIC/PNG/WebP parser), `apps/web/src/domains/image/server/policy/blank-capture.ts` (208 LOC PNG Paeth unfilter + ink scan + PDF stream inflate), and `apps/web/src/domains/image/server/repo/image-integrity.ts` (magic-byte sniffing + header dimensions + `probe_image_render`) into `crates/recipebridge` under `model-images`.
   - Remove the `image-dimensions` npm dependency and copy bytes across WASM once per inspection.
3. **Product title pack-size extraction:**
   - Move `apps/web/src/server/lib/title-unit-size.ts` into `crates/recipebridge` (`propose_size_from_title` and batched `propose_sizes_from_titles`), keeping the unit-alternation string exported for Postgres `~*` prefiltering.
4. **Perceptual hash 2D DCT and Hamming matcher (Swift -> Rust via `cubby-ffi`):**
   - Move `PerceptualHash64` 32x32 luminance DCT (as separable 1D+1D) and `HashIndex.candidates` (indexed Hamming search such as multi-index hashing or VP-tree plus `PhotoMatchVerdict`) from `apps/apple/CubbyKit/Sources/CubbyKit/Photo/{PerceptualHash.swift,HashIndex.swift}` into Rust exposed via `cubby-ffi`, preserving exact tiebreak ordering and verifying speedup on synthetic 90k x 6k data.
5. **Credential and diagnostic secret scrubber (TS + Swift -> Rust):**
   - Move the Worker error-message scrubbing policy and `apps/apple/CubbyKit/Sources/CubbyKit/API/DiagnosticScrubber.swift` into one linear-time Rust `regex` module shared by Worker WASM and `cubby-ffi` (eliminating `CUBBY-APPLE-AF` main-thread ICU regex hangs and redaction drift). Keep browser Sentry `beforeSend` independent so it works before WASM loads.
6. **Single-owner culinary/nutrition consolidation:**
   - Export batched `resolve_recipe_decisions` from `crates/recipebridge/src/decisions.rs` and remove the hand-mirrored `resolveLineChoice` logic in `apps/web/src/lib/recipe-decisions.ts`.
   - Fold `apps/web/src/lib/label-nutrition.ts` and `usdaFoodState`/`servingBasisUnit` (`apps/web/src/lib/unit-mapping-utils.ts`) into `crates/recipebridge/src/food_mappings.rs`.
   - Move `apps/web/src/lib/recipe-normalization.ts` into `crates/recipebridge/src/parse.rs`.
7. **Expose existing `recipebridge` exports in `cubby-ffi`:**
   - Expose `parse_rich_text`, `parse_ingredient_lines`, `parse_quantity`, `parse_amount`, `format_amount_shopper`, `format_kcal`, `format_currency_range`, `product_code_search_terms`, and `scale_estimate`/`scale_nutrition_totals` in `crates/cubby-ffi` with clean `CubbyKit` wrappers.
8. **Fix the 3 small adjacent Swift vs. TS drifts directly in Swift (do not move to Rust):**
   - `AuditEntryFolding.swift:46-53`: match `audit-log-fold.ts:51-52` by not folding entries that carry `provenance`.
   - `FieldEnvelopePresentation.swift:288-459`: align `unknownCallNote`, `columnLabel("cost")`, and `instant(_:)` timezone pinning with `packages/schemas/src/field-envelope-presentation.ts`.
   - `DisplayMediaRepresentation.swift:38-82`: align `prefersContainFit` (`label`/`screenshot`) and the `URL?` overload's `preferredKind` vetting with `packages/schemas/src/image-summary.ts`.

### Explicit Non-Goals (Keep Out of Rust)

- Web-shell formatters kept WASM-free (`number-format.ts`, `date-format.ts`, `image-url.ts`).
- Timezone/IANA logic (`household-date.ts`).
- Schema-coupled UI copy and tiny predicates (`FieldEnvelopePresentation`, `DisplayMediaRepresentation`, `ReportChoiceAnswers`, `RelativeDate`, `upc.ts`, `shortcode.ts`).
- Worker-only small-N finance matching solvers (`payment-match.ts`, `duplicate-source-order.ts`), `postal-mime`, `ical.js`/`@xmldom/xmldom`, and the offline USDA CSV release builder.
- Do not link `CubbyFFI` into `CubbyLiveActivity` (WidgetKit memory cap).

### PR 2 Verification Gates

- Run `pnpm generate` if contracts/generated files change.
- Rust: `cargo test --workspace`, `cargo clippy --workspace --all-targets -- -D warnings`, `node tools/ensure.ts wasm` (and compare gzipped `.wasm` sizes for `browser`, `worker`, `cookbook`).
- Web: `pnpm exec vp lint .`, `node tools/tsc.ts --noEmit -p apps/web/tsconfig.json`, `pnpm exec vp fmt --check <changed-files>`, targeted `pnpm --dir apps/web exec vp test run --project <unit|ui|mcp-contract>`, and client bundle check (`check-client-bundle.ts` verifying WASM stays out of the initial entry chunk).
- Apple: `pnpm apple check lint`, Swift unit tests covering `CubbyKit`/`CubbyFFI` golden vectors, `PerceptualHash`/`HashIndex`, `DiagnosticScrubber`, `SourceMoneyFormat`, and drift fixes.
- Post-merge: watch deploy to production, verify live endpoints, UI, Sentry, and Cloudflare metrics, and trigger the Apple TestFlight workflow on `main`.
