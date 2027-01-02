/**
 * Private, offline evaluation. Use opaque cohort and variant keys. Supply all
 * reviewed variants, including abstentions and independently audited accepts.
 * Include training and prompt precedents in excludedVariants. No provider or DB.
 * Each call covers one frozen model and prompt revision. Output cannot grant
 * write authority. A new class still needs review before changing its policy.
 */
import { readFileSync } from "node:fs";
import { z } from "zod";

const key = z.string().trim().min(1);
const batch = z.strictObject({
  revision: key,
  excludedVariants: z.array(key),
  examples: z
    .array(
      z.strictObject({
        variant: key,
        seller: key,
        field: z.enum(["brandId", "categoryId", "productId"]),
        difficulty: z.enum(["simple", "variant"]),
        predicted: key.nullable(),
        reviewed: key.nullable(),
        confidence: z.number().min(0).max(1),
        blocked: z.boolean(),
        auditedAccept: z.boolean(),
      }),
    )
    .min(1),
});

function confidenceBand(value: number) {
  return value >= 0.99
    ? "[99%,100%]"
    : value >= 0.95
      ? "[95%,99%)"
      : "[0%,95%)";
}

function score(input: z.infer<typeof batch>) {
  const seen = new Set<string>();
  const excluded = new Set(input.excludedVariants);
  const sellers = new Map<string, number>();
  type Example = z.infer<typeof batch>["examples"][number];
  const groups = new Map<string, [Example, ...Example[]]>();
  for (const row of input.examples) {
    const id = JSON.stringify([row.variant, row.field]);
    if (excluded.has(row.variant) || seen.has(id))
      throw new Error("Repeated or non-held-out variant");
    seen.add(id);
    if (!sellers.has(row.seller)) sellers.set(row.seller, sellers.size + 1);
    const band = confidenceBand(row.confidence);
    const group = JSON.stringify([row.seller, row.field, row.difficulty, band]);
    const rows = groups.get(group);
    if (rows) rows.push(row);
    else groups.set(group, [row]);
  }
  return Array.from(groups.values(), (rows) => {
    const first = rows[0];
    const picks = rows.filter((row) => !row.blocked && row.predicted !== null);
    const corrections = picks.filter(
      (row) => row.predicted !== row.reviewed,
    ).length;
    return {
      sellerGroup: sellers.get(first.seller),
      band: confidenceBand(first.confidence),
      field: first.field,
      difficulty: first.difficulty,
      samples: rows.length,
      abstentions: rows.length - picks.length,
      meanConfidence: picks.length
        ? picks.reduce((sum, row) => sum + row.confidence, 0) / picks.length
        : null,
      auditedAccepts: picks.filter(
        (row) => row.auditedAccept && row.predicted === row.reviewed,
      ).length,
      corrections,
      falseLinks: first.field === "productId" ? corrections : 0,
      correctionRate: picks.length ? corrections / picks.length : null,
    };
  });
}

try {
  const input = batch.parse(JSON.parse(readFileSync(0, "utf8")));
  process.stdout.write(JSON.stringify(score(input), null, 2) + "\n");
} catch {
  process.stderr.write(
    "Invalid evaluation input. Check schema, held-out variants and duplicates.\n",
  );
  process.exitCode = 1;
}
