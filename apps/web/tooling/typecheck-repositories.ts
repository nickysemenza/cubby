import {
  copyFileSync,
  existsSync,
  globSync,
  linkSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, join, relative, resolve } from "node:path";

export const repositoryOwners = [
  "src/server/generic/push/repo/admission.ts",
  "src/server/kernel/publication.ts",
  "src/server/kernel/work-errors.ts",
  "src/server/kernel/pass-timing.ts",
  "src/server/kernel/quiet-hours.ts",
  "src/server/kernel/sql-time.ts",
  "src/server/kernel/held-gap-classification.ts",
  "src/server/kernel/failure.ts",
  "src/server/kernel/page-work.ts",
  "src/server/kernel/ask-rejection.ts",
  "src/server/domains/run/repo/run-rollup.ts",
  "src/server/domains/work/repo/work-flow.ts",
  "src/server/domains/run/repo/work-attention.ts",
  "src/server/domains/run/repo/import-review-read.ts",
  "src/server/domains/run/repo/finding-expiry.ts",
  "src/server/domains/run/repo/cohort-input.ts",
  "src/server/domains/image-processing/repo/execution-receipts.ts",
  "src/server/domains/image-processing/repo/waiting-classifier.ts",
  "src/server/generic/embedding/repo/vectorize-sync.ts",
  "src/server/db/computed/search-normalization.ts",
  "src/server/lib/sha256-text.ts",
  "src/server/domains/transaction-import/repo/statement-policy-wire.ts",
  "src/server/domains/financial-transaction/policy/spending-category.ts",
  "src/server/domains/purchase-import/policy/replacement-lines.ts",
  "src/server/domains/vendor/policy/booking-vendor.ts",
  "src/server/domains/vendor/policy/purchase-folds.ts",
  "src/server/domains/purchase/repo/booking-fold.ts",
  "src/server/domains/purchase/repo/booking-fold-lines.ts",
  "src/server/lib/merge-notes.ts",
  "src/server/domains/financial-transaction/policy/recorded-spending.ts",
  "src/server/domains/financial-transaction/policy/allocation-set.ts",
  "src/server/domains/purchase-import/policy/payment-match.ts",
  "src/server/domains/purchase-import/policy/order-booking.ts",
  "src/server/domains/purchase-import/policy/order-identity.ts",
  "src/server/domains/purchase-import/repo/order-identity-sql.ts",
  "src/server/domains/purchase-import/policy/payment-keys.ts",
  "src/server/domains/purchase-import/policy/combined-charge.ts",

  "src/server/domains/financial-transaction/policy/booking-rows.ts",
  "src/server/domains/financial-account/policy/purchaser.ts",
  "src/server/domains/financial-transaction/policy/booking-action.ts",
  "src/server/domains/financial-transaction/policy/booking-fingerprint.ts",
  "src/server/domains/financial-transaction/policy/settlement-window.ts",
  "src/server/domains/financial-transaction/policy/statement-account.ts",
  "src/server/domains/financial-transaction/policy/spending-prerequisites.ts",
  "src/server/domains/purchase-import/policy/accepted-source.ts",
  "src/server/domains/purchase-import/policy/import-lines.ts",
  "src/server/domains/purchase-import/policy/import-plan.ts",
  "src/server/domains/purchase-import/policy/replacement-attributions.ts",
  "src/server/domains/purchase-import/policy/retained-payments.ts",
  "src/server/domains/transaction-import/policy/source-identity-plan.ts",
  "src/server/domains/transaction-import/policy/source-intake-plan.ts",
  "src/server/ai/policy/feature-identity.ts",
  "src/server/domains/image-processing/repo/description-policy.ts",
  "src/server/domains/image-processing/repo/processor-policy.ts",
  "src/server/generic/relatedness/repo/scalar-overlap.ts",
  "src/server/generic/problems/repo/problem-filter-semantics.ts",
  "src/server/generic/problems/repo/problem-registry-validation.ts",
  "src/server/wasm.ts",
  "src/server/domains/vendor/repo/vendor-name-match.ts",
  "src/server/domains/shipment/repo/carrier-evidence.ts",
  "src/server/domains/purchase-import/repo/sender-attribution-read.ts",
  "src/server/domains/purchase-import/repo/email-decisions.ts",
  "src/server/domains/purchase-import/repo/mail-import-settings.ts",
  "src/server/domains/purchase-import/repo/controlled-mail-import.ts",
  "src/server/domains/purchase-import/repo/gmail/mail-coverage.ts",
  "src/server/db/entity-identity-ddl.ts",
  "src/server/domains/product/repo/service-category.ts",
  "src/server/domains/product/repo/list-enrichment.ts",
  "src/server/db/computed/vendor-account-label.ts",
  "src/server/db/computed/money.ts",
  "src/server/domains/usda-food/repo/usda-helpers.ts",
  "src/server/generated/entity-field-envelope-projectors.gen.ts",
  "src/server/domains/purchase/repo/purchase-evidence-policy.ts",
  "src/server/generic/data-quality/repo/presentation.ts",

  "src/server/generic/suggestions/repo/pending-admission.ts",
  "src/server/domains/transaction-import/repo/statement-charge.ts",
  "src/server/domains/transaction-import/policy/statement-transaction-kind.ts",
  "src/server/domains/transaction-import/policy/statement-effective-movement.ts",
  "src/server/domains/transaction-import/repo/source-observation-state.ts",
  "src/server/domains/email/repo/decision-projection.ts",
  "src/server/domains/email/repo/email-decision-sql.ts",
  "src/server/domains/purchase-import/repo/accepted-order-read.ts",
  "src/server/domains/financial-transaction/repo/financial-source-evidence.ts",
  "src/server/domains/financial-transaction/repo/transaction-money.ts",
  "src/server/generic/derived/repo/read.ts",
  "src/server/generic/derived/repo/rebuild.ts",
  "src/server/generic/derived/repo/snapshot-state.ts",
  "src/server/domains/run/repo/run-execution.ts",
  "src/server/generic/derived/repo/compute.ts",
  "src/server/generic/shortcode/repo/shortcode-resolver.ts",
  "src/server/domains/product/repo/field-envelope.ts",
  "src/server/domains/email/repo/field-envelope.ts",
  "src/server/generic/derived/repo/inherited-resolution.ts",
  "src/server/generic/entity-graph/repo/record-label.ts",
  "src/server/generic/derived/repo/envelope.ts",
  "src/server/generic/derived/repo/public-read.ts",
  "src/server/generic/list/repo/page-fields.ts",
  "src/server/generic/list/repo/read-demand.ts",
  "src/server/domains/image-processing/repo/image-representations.ts",
  "src/server/generic/relatedness/repo/relationship-query.ts",
  "src/server/db/computed/source-transaction-settlement-sql.ts",
  "src/server/db/computed/source-occurrence-history-sql.ts",
  "src/server/domains/purchase/repo/purchase-purchaser.ts",
  "src/server/domains/financial-transaction/repo/settlement-conflicts.ts",
  "src/server/generic/derived/repo/assignment-read.ts",
  "src/server/generic/derived/repo/read-context.ts",
  "src/server/domains/purchase/repo/purchase-spending-events.ts",
  "src/server/domains/purchase/repo/purchase-spending.ts",
  "src/server/domains/purchase/repo/settlement-predicates.ts",
  "src/server/domains/run/repo/report-run-results.ts",
  "src/server/db/kernel-schema.ts",
  "src/server/generic/suggestions/repo/suggestion-decisions.ts",
  "src/server/db/quality-snapshot-schema.ts",
  "src/server/db/read-snapshot-schema.ts",
  "src/server/db/derived-declarations.ts",
  "src/server/db/derived-source-sql.ts",
  "src/server/domains/project/repo/start-date-sql.ts",
  "src/server/domains/product/repo/cost-sql.ts",
  "src/server/db/shipment-identity-ddl.ts",
  "src/server/db/mail-discovery-ddl.ts",
  "src/server/lib/canonical-json.ts",
  "src/server/db/computed/product-classification-evidence.ts",
  "src/server/db/computed/product-brand-sql.ts",
  "src/server/db/computed/text-whitespace.ts",
  "src/server/lib/name-alias-match.ts",
  "src/server/lib/live-row.ts",
  "src/server/lib/sort-only-sql.ts",
  "src/server/db/computed/image-read-scope.ts",
  "src/server/generated/shortcode-tables.gen.ts",
  "src/server/generic/shortcode/repo/shortcode-tables.ts",
  "src/server/generic/shortcode/repo/shortcode-utils.ts",
  "src/server/generic/audit-log/repo/field-write.ts",
  "src/server/generic/suggestions/repo/field-input-fence.ts",
  "src/server/entity-kernel/repo/entity-identity-writer.ts",
  "src/server/errors/db-errors.ts",

  "src/server/generic/entity-links/repo/entity-external-ids.ts",
  "src/server/domains/product/repo/gtin.ts",
  "src/server/domains/product/repo/identifier-locks.ts",
  "src/server/domains/product/repo/find-by-external-ids.ts",
  "src/server/domains/product/repo/external-id-collisions.ts",
  "src/server/domains/product/repo/external-id-types.ts",
  "src/server/db/generated/identity-storage-tables.gen.ts",
  "src/server/db/external-identifier-tables.ts",
  "src/server/db/schema-primitives.ts",
  "src/server/db/entity-identity-schema.ts",
  "src/server/db/helpers/predicates.ts",
  "src/server/db/helpers/related.ts",
  "src/server/db/helpers/relational-sql.ts",
  "src/server/db/generated/entity-table-definitions.gen.ts",
  "src/server/db/retained-tables.ts",
  "src/server/db/helpers/array-param.ts",
  "src/server/db/helpers/query.ts",
  "src/server/db/helpers/requested.ts",
  "src/server/db/entity-embedding-predicates.ts",
  "src/server/db/sql-enum.ts",
  "src/server/db/helpers/crud.ts",
  "src/server/db/helpers/transform.ts",
  "src/server/generic/list/repo/list-contracts.ts",
  "src/server/db/computed/effective-field.ts",
  "src/server/domains/product-category/repo/category-feature.ts",
  "src/server/generic/entity-links/repo/entity-links.ts",
  "src/server/domains/image/repo/image-description-read.ts",
  "src/server/generic/suggestions/repo/suggestion-state.ts",
  "src/server/generic/suggestions/repo/suggestion.ts",
  "src/server/domains/purchase-import/repo/email-review-intent.ts",
  "src/server/domains/purchase-import/repo/email-evidence-write-scope.ts",
  "src/server/domains/financial-transaction/repo/duplicate-spend.ts",
  "src/server/generic/problems/repo/reparse.ts",
  "src/server/entity-kernel/repo/entity-identity.ts",
  "src/server/entity-kernel/repo/debug.ts",
  "src/server/entity-kernel/repo/singular-attachment.ts",
  "src/server/domains/email/repo/email-financial-associations.ts",
  "src/server/domains/ledger-party/repo/current-member-party.ts",
  "src/server/domains/device/repo/device-participation.ts",
  "src/server/domains/spending-category/repo/spending-classification-review-authorization.ts",
  "src/server/domains/inventory/repo/stock-tracking.ts",
  "src/server/domains/inventory/repo/product-stock.ts",
  "src/server/domains/product/repo/product-identifier-source.ts",
  "src/server/domains/product/repo/upc-lookup-cache.ts",
  "src/server/domains/recipe/repo/totals.ts",
  "src/server/domains/location/repo/ai-description.ts",
  "src/server/domains/location/repo/home.ts",
  "src/server/domains/mail/repo/retained-mail.ts",
  "src/server/domains/run/repo/purpose-policy.ts",
  "src/server/domains/run/repo/member-session-lease.ts",
  "src/server/domains/run/repo/agent-capabilities.ts",
  "src/server/domains/run/repo/agent-auth.ts",
  "src/server/domains/purchase-import/repo/gmail/reclassification-receipt.ts",
  "src/server/db/advisory-lock.ts",
  "src/server/domains/shipment/repo/carrier-recognition.ts",
  "src/server/domains/financial-transaction/repo/financial-evidence.ts",
  "src/server/domains/financial-account/repo/purchaser.ts",
  "src/server/domains/expense/repo/attribution-defaults.ts",
  "src/server/domains/expense/repo/expense-category-resolution.ts",
  "src/server/db/external-id-schema.ts",
  "src/server/db/auth.schema.ts",
  "src/server/db/entity-link-schema.ts",
  "src/server/observability/list-read-tracing.ts",
  "src/server/clients/r2-public-url.ts",
  "src/server/lib/zod-utils.ts",
  "src/server/db/helpers/dependency-graph.ts",
  "src/server/db/computed/product-category-sql.ts",
  "src/server/db/computed/location-ai-description.ts",
  "src/server/domains/cookbook/repo/cookbook-source-count.ts",
  "src/server/domains/email/repo/discovery-email-audit.ts",
  "src/server/domains/email/repo/email-purchase-associations.ts",
  "src/server/domains/email/repo/email-purchase-links.ts",
  "src/server/domains/email/repo/import-outcome.ts",
  "src/server/domains/email/repo/import-question-policy.ts",
  "src/server/domains/email/repo/email-sql.ts",
  "src/server/domains/email/repo/email-link-decision.ts",
  "src/server/domains/expense/repo/line-role-classifier.ts",
  "src/server/domains/expense/repo/match-grading.ts",
  "src/server/domains/financial-transaction/repo/financial-allocation-integrity.ts",
  "src/server/domains/financial-transaction/repo/financial-statement-preview.ts",
  "src/server/domains/financial-transaction/repo/financial-statement-projection.ts",
  "src/server/domains/financial-transaction/repo/payment-notice-proof.ts",
  "src/server/domains/image/repo/image-displayability.ts",
  "src/server/domains/image/repo/image-identification.ts",
  "src/server/domains/image/repo/image-integrity.ts",
  "src/server/domains/ingredient/repo/nutrition-product.ts",
  "src/server/domains/inventory/repo/ownership-evidence.ts",
  "src/server/domains/inventory/repo/slot.ts",
  "src/server/domains/inventory/repo/types.ts",
  "src/server/domains/location/repo/identity-product.ts",
  "src/server/domains/location/repo/internal-types.ts",
  "src/server/domains/location/repo/location-valuation-rollup.ts",
  "src/server/domains/location/repo/parse-type.ts",
  "src/server/domains/location/repo/tree-depth.ts",
  "src/server/domains/photo-import/repo/photo-correctness.ts",
  "src/server/domains/photo-import/repo/run/photo-group-steps.ts",
  "src/server/domains/plant/repo/windows.ts",
  "src/server/domains/product-category/repo/category-connections.ts",
  "src/server/domains/product/repo/book-title-match.ts",
  "src/server/domains/product/repo/conversion-coverage.ts",
  "src/server/generic/data-quality/repo/work-gaps.ts",
  "src/server/domains/product/repo/discard-preview.ts",
  "src/server/domains/product/repo/helpers.ts",
  "src/server/domains/product/repo/kit-projection.ts",
  "src/server/domains/product/repo/nutrition-display.ts",
  "src/server/domains/product/repo/product-variant-comparison.ts",
  "src/server/domains/product/repo/match/product-match-ranking.ts",
  "src/server/domains/product/repo/write/scan-code.ts",
  "src/server/domains/project/repo/external-links.ts",
  "src/server/domains/purchase-import/repo/email-content.ts",
  "src/server/domains/purchase-import/repo/gmail/candidate-source.ts",
  "src/server/domains/purchase-import/repo/gmail/checksum.ts",
  "src/server/domains/purchase-import/repo/gmail/discovery-admission.ts",
  "src/server/domains/purchase-import/repo/gmail/evidence-candidates.ts",
  "src/server/domains/purchase-import/repo/gmail/normalize.ts",
  "src/server/domains/purchase-import/repo/gmail/original-capture.ts",
  "src/server/domains/purchase-import/repo/gmail/targets.ts",
  "src/server/domains/purchase-import/repo/gmail/types.ts",
  "src/server/domains/purchase-import/repo/gmail/vendor-identity.ts",
  "src/server/domains/purchase-import/repo/gmail/vendor-mail-scope.ts",
  "src/server/domains/purchase-import/repo/import-scope.ts",
  "src/server/domains/purchase-import/repo/mail-run-membership.ts",
  "src/server/domains/purchase-import/repo/mail-source-identity.ts",
  "src/server/domains/purchase-import/repo/manufacturer-identity.ts",
  "src/server/domains/purchase-import/repo/source-claim-family.ts",
  "src/server/domains/purchase-import/repo/source-order-key.ts",
  "src/server/domains/purchase-import/repo/writer-policy.ts",
  "src/server/domains/purchase-import/repo/payment-evidence.ts",
  "src/server/domains/purchase/repo/purchase-link-draft.ts",
  "src/server/domains/purchase/repo/purchase-settlement-allocation.ts",
  "src/server/domains/purchase/repo/purchase-settlement-review.ts",
  "src/server/domains/purchase/repo/settlement-grace.ts",
  "src/server/domains/recipe/repo/helpers.ts",
  "src/server/domains/recipe/repo/internal-types.ts",
  "src/server/domains/recipe/repo/meta.ts",
  "src/server/domains/recipe/repo/servings.ts",
  "src/server/domains/recipe/repo/source.ts",
  "src/server/domains/purchase-import/repo/execution-lineage.ts",
  "src/server/domains/run/repo/run-reclassification-read.ts",
  "src/server/domains/run/repo/run-target-merge.ts",
  "src/server/domains/transaction-import/policy/source-transaction-record-identity.ts",
  "src/server/domains/task/repo/blocking-sql.ts",
  "src/server/domains/task/repo/briefing-commands.ts",
  "src/server/domains/task/repo/helpers.ts",
  "src/server/domains/task/repo/maintenance.ts",
  "src/server/domains/task/repo/summary.ts",
  "src/server/domains/task/repo/today-briefing.ts",
  "src/server/domains/vendor/repo/merchant-vendor-inference.ts",
  "src/server/entity-kernel/repo/detail-display-labels.ts",
  "src/server/entity-kernel/repo/impact.ts",
  "src/server/entity-kernel/repo/relation-preflight.ts",
  "src/server/generic/audit-log/repo/audit-receipts.ts",
  "src/server/generic/data-quality/repo/exception-reasons.ts",
  "src/server/generic/data-quality/repo/registry.ts",
  "src/server/generic/embedding/repo/semantic/hash.ts",
  "src/server/generic/embedding/repo/semantic/text.ts",
  "src/server/generic/entity-links/repo/dependency-edges.ts",
  "src/server/generic/entity-report/repo/finance-section.ts",
  "src/server/generic/entity-report/repo/fold-repeats.ts",
  "src/server/generic/entity-report/repo/record-items.ts",
  "src/server/domains/purchase/repo/report-purchase-reconciliation.ts",
  "src/server/generic/field-explanation/repo/explanation-reference-values.ts",
  "src/server/generic/list/repo/hierarchy.ts",
  "src/server/generic/list/repo/list-all.ts",
  "src/server/generic/list/repo/list-display-labels.ts",
  "src/server/generic/list/repo/list-read-adapters.ts",
  "src/server/generic/list/repo/terms.ts",
  "src/server/generic/merge/repo/collisions.ts",
  "src/server/generic/problems/repo/detectors-label-variants.ts",
  "src/server/generic/problems/repo/unused-aliases.ts",
  "src/server/generic/search/repo/search-lexical.ts",
] as const;

export function createRepositoryPrograms(
  appRoot: string,
  owners: readonly string[],
) {
  const app = resolve(appRoot);
  const repository = resolve(app, "../..");
  const repositoryState = join(app, "artifacts/repository-typecheck");
  const repositoryCache = join(repositoryState, "emit");
  const repositoryOutput = join(app, "artifacts/repository-contracts");
  const repositoryConfig = join(repositoryState, "tsconfig.repositories.json");
  const repositoryServerConfig = join(repositoryState, "tsconfig.server.json");
  const repositoryBuildInfo = join(repositoryState, "repositories.tsbuildinfo");

  function writeConfig(file: string, value: unknown) {
    const content = JSON.stringify(value, null, 2) + "\n";
    if (existsSync(file) && readFileSync(file, "utf8") === content) return;
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }

  /** One ownership roster drives roots, consumer exclusions and exact contract paths. */
  function configureRepositoryPrograms(): void {
    const paths = {
      "~/*": [join(app, "src/*")],
      "tooling/*": [join(app, "tooling/*")],
    };
    writeConfig(repositoryConfig, {
      extends: join(app, "tsconfig.json"),
      include: [],
      exclude: [],
      files: [...owners, ...globSync("src/**/*.d.ts", { cwd: app })].map(
        (file) => join(app, file),
      ),
      compilerOptions: {
        types: ["vite/client"],
        rootDir: repository,
        outDir: repositoryCache,
        tsBuildInfoFile: repositoryBuildInfo,
        incremental: true,
        noEmit: false,
        noCheck: false,
        isolatedDeclarations: false,
        declaration: true,
        emitDeclarationOnly: true,
        noEmitOnError: true,
        paths: {
          ...paths,
          "~/server/generic/changes/repo/change": [
            join(
              app,
              "artifacts/server-contracts/server/generic/changes/repo/change.d.ts",
            ),
          ],
          "~/server/entity-kernel/read.boundary": [
            join(
              app,
              "artifacts/server-contracts/server/entity-kernel/read.boundary.d.ts",
            ),
          ],
          "~/server/db/repository-access.boundary": [
            join(
              app,
              "artifacts/server-contracts/server/db/repository-access.boundary.d.ts",
            ),
          ],
        },
      },
    });
    const server = JSON.parse(
      readFileSync(join(app, "tsconfig.server.json"), "utf8"),
    );
    writeConfig(repositoryServerConfig, {
      extends: join(app, "tsconfig.server.json"),
      exclude: [...server.exclude, ...owners].map((file: string) =>
        join(app, file),
      ),
      compilerOptions: {
        tsBuildInfoFile: join(repositoryState, "server.tsbuildinfo"),
        paths: {
          ...paths,
          ...Object.fromEntries(
            owners.map((file) => [
              `~/${file.slice(4, -3)}`,
              [join(repositoryOutput, "apps/web", file.slice(0, -3) + ".d.ts")],
            ]),
          ),
        },
      },
    });
  }

  const inventoryFile = join(repositoryState, "outputs.json");
  const outputFor = (file: string) =>
    join("apps/web", file.slice(0, -3) + ".d.ts");
  const revision = () =>
    existsSync(repositoryBuildInfo)
      ? statSync(repositoryBuildInfo, { bigint: true }).mtimeNs.toString()
      : "";

  /** The checked emitter's cache and build-info survive no-op and partial emits. */
  function buildRepositories(
    compiler: string,
    compile: (args: string[]) => void,
    args: string[],
  ): void {
    let inventory: { revision: string; files: string[] } | undefined =
      existsSync(inventoryFile)
        ? JSON.parse(readFileSync(inventoryFile, "utf8"))
        : undefined;
    const expected = [...owners.map(outputFor), ...(inventory?.files ?? [])];
    if (
      !inventory?.revision ||
      expected.some((file) => !existsSync(join(repositoryCache, file)))
    )
      rmSync(repositoryBuildInfo, { force: true });
    compile(["--build", repositoryConfig, ...args]);
    // A stopped process may have committed compiler state before this inventory.
    if (inventory?.revision !== revision()) {
      const graph = new Set(
        execFileSync(
          process.execPath,
          [compiler, "-p", repositoryConfig, "--listFilesOnly"],
          { cwd: app, encoding: "utf8", maxBuffer: 4 * 1024 * 1024 },
        ).split(/\r?\n/u),
      );
      const files = globSync("**/*.d.ts", { cwd: repositoryCache })
        .filter((file) => {
          const stem = resolve(repository, file.slice(0, -5));
          return graph.has(stem + ".ts") || graph.has(stem + ".tsx");
        })
        .sort();
      for (const file of owners.map(outputFor))
        if (!files.includes(file))
          throw new Error(`Missing checked repository declaration: ${file}`);
      const current = new Set(files);
      for (const file of globSync("**/*.d.ts", { cwd: repositoryCache }))
        if (!current.has(file)) rmSync(join(repositoryCache, file));
      inventory = { revision: revision(), files };
      writeConfig(inventoryFile, inventory);
    }
    if (!inventory)
      throw new Error("Repository declaration inventory was not produced");
    validateRepositoryDeclarations(inventory.files);
    publishRepositories(inventory.files);
  }

  /** Publish a complete checked set; unchanged declarations retain their inodes/mtimes. */
  function publishRepositories(files: readonly string[]): void {
    const pending = join(repositoryState, "publish.pending");
    const backup = join(repositoryState, "publish.previous");
    if (!existsSync(repositoryOutput) && existsSync(backup))
      renameSync(backup, repositoryOutput);
    const previous = globSync("**/*.d.ts", { cwd: repositoryOutput }).sort();
    const equal = (file: string) =>
      existsSync(join(repositoryOutput, file)) &&
      readFileSync(join(repositoryCache, file)).equals(
        readFileSync(join(repositoryOutput, file)),
      );
    if (
      previous.length === files.length &&
      files.every((file, index) => previous[index] === file && equal(file))
    )
      return;
    rmSync(pending, { recursive: true, force: true });
    mkdirSync(pending, { recursive: true });
    for (const file of files) {
      const target = join(pending, file);
      mkdirSync(dirname(target), { recursive: true });
      if (equal(file)) linkSync(join(repositoryOutput, file), target);
      else copyFileSync(join(repositoryCache, file), target);
    }
    rmSync(backup, { recursive: true, force: true });
    if (existsSync(repositoryOutput)) renameSync(repositoryOutput, backup);
    try {
      renameSync(pending, repositoryOutput);
    } catch (error) {
      if (existsSync(backup)) renameSync(backup, repositoryOutput);
      throw error;
    }
    rmSync(backup, { recursive: true, force: true });
  }

  function validateRepositoryDeclarations(files: readonly string[]): void {
    const complete = new Set(
      files.map((file) => resolve(repositoryCache, file)),
    );
    for (const file of files) {
      const content = readFileSync(join(repositoryCache, file), "utf8");
      for (const match of content.matchAll(
        /\b(?:from\s+|import\s*\(\s*)["']([^"']+)["']/gu,
      )) {
        const specifier = match[1]!;
        if (!specifier.startsWith(".")) continue;
        const path = resolve(repositoryCache, dirname(file), specifier).replace(
          /\.(?:[cm]?js|tsx?)$/u,
          "",
        );
        if (
          !complete.has(path + ".d.ts") &&
          !complete.has(join(path, "index.d.ts"))
        )
          throw new Error(
            `Incomplete repository declaration ${file}: ${specifier} (${relative(repositoryCache, path)})`,
          );
      }
    }
  }

  return {
    configure: configureRepositoryPrograms,
    build: buildRepositories,
    config: repositoryConfig,
    serverConfig: repositoryServerConfig,
    output: repositoryOutput,
    cache: repositoryCache,
    state: repositoryState,
  };
}

export const repositoryPrograms = createRepositoryPrograms(
  resolve(import.meta.dirname, ".."),
  repositoryOwners,
);
