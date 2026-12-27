/** What a Product group is called: the words its members' names share. */
import {
  differingGroupFactKeys,
  type ProductGroupFacts,
} from "@cubby/schemas/product-group";

type TitledMember = { name: string; facts: ProductGroupFacts };

const MAX_TAIL_WORDS = 7;
/** Words that only join others, so a title neither ends with nor starts on one. */
const TRAILING = /^(?:x|×|for|in|with|and|&|size|of|or|by|a|the|w)$/iu;
const LEADING = /^(?:x|×|for|in|with|and|&|of|or)$/iu;

const wordsOf = (text: string) => text.trim().split(/\s+/u).filter(Boolean);

/** A word as compared: lowercase, without the punctuation around it. */
const wordKey = (word: string) =>
  word
    .normalize("NFKC")
    .toLowerCase()
    .replace(/^[^\p{L}\p{N}#]+|[^\p{L}\p{N}%"”]+$/gu, "");

/** The longest run of words both lists have in the same order. */
function sharedWords(a: readonly string[], b: readonly string[]): string[] {
  const left = a.filter(wordKey);
  const right = b.filter(wordKey);
  const same = (i: number, j: number) =>
    wordKey(left[i]!) === wordKey(right[j]!);
  const best = Array.from({ length: left.length + 1 }, () =>
    Array.from({ length: right.length + 1 }, () => 0),
  );
  for (let i = left.length - 1; i >= 0; i -= 1)
    for (let j = right.length - 1; j >= 0; j -= 1)
      best[i]![j] = same(i, j)
        ? best[i + 1]![j + 1]! + 1
        : Math.max(best[i + 1]![j]!, best[i]![j + 1]!);
  const shared: string[] = [];
  let i = 0;
  let j = 0;
  while (i < left.length && j < right.length) {
    if (same(i, j)) {
      shared.push(left[i]!);
      i += 1;
      j += 1;
    } else if (best[i + 1]![j]! >= best[i]![j + 1]!) i += 1;
    else j += 1;
  }
  return shared;
}

function withoutValues(name: string, values: readonly string[]): string {
  return [...values]
    .sort((a, b) => b.length - a.length)
    .reduce((rest, value) => {
      const pattern = wordsOf(value)
        .map((word) => word.replace(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`))
        .join(String.raw`\s+`);
      return pattern
        ? rest.replace(
            new RegExp(
              String.raw`(?<![\p{L}\p{N}])${pattern}(?![\p{L}\p{N}])`,
              "iu",
            ),
            " ",
          )
        : rest;
    }, name);
}

function dropTrailing(words: readonly string[]): string[] {
  const kept = [...words];
  while (kept.length) {
    const key = wordKey(kept.at(-1)!);
    if (key && !TRAILING.test(key)) break;
    kept.pop();
  }
  return kept;
}

function tidyTitle(words: readonly string[]): string {
  const kept = dropTrailing(words);
  while (kept.length && LEADING.test(wordKey(kept[0]!))) kept.shift();
  const text = kept.join(" ");
  const open = text.lastIndexOf("(");
  const closed = open > text.lastIndexOf(")") ? text.slice(0, open) : text;
  return (closed.includes("(") ? closed : closed.replace(/\)+$/u, ""))
    .replace(/[\s,/\-–—:;]+$/u, "")
    .trim();
}

/** Shared words after the shared start, up to the first measure, aside or clause. */
function titleTail(shared: readonly string[]): string[] {
  const tail: string[] = [];
  for (const word of shared) {
    const key = wordKey(word);
    if (/\d|[()]/u.test(word) || tail.length >= MAX_TAIL_WORDS) break;
    if (tail.length >= 2 && /^(?:with|for|in)$/u.test(key)) break;
    if (key.length < 2 || key === "size") continue;
    tail.push(word);
    if (/[,;:]$/u.test(word)) break;
  }
  return tail;
}

/**
 * The words every name starts with, then the ones they share further on once
 * their own size, color or flavor is left out: "Alder Sea Salt Chips" and
 * "Alder Lime Chips" are "Alder Chips". Names that start differently use all
 * their shared words, or the shortest name when too few are shared.
 */
export function groupDisplayTitle(members: readonly TitledMember[]): string {
  const [first] = members;
  if (!first) return "";
  const names = members.map(({ name, facts }) => {
    const values = [
      facts.count?.value,
      facts.amount?.value,
      facts.size?.value,
    ].filter(
      (value): value is string =>
        !!value && /\d[\d .-]*[\p{L}"'″′]/u.test(value),
    );
    const cleaned = tidyTitle(wordsOf(withoutValues(name, values)));
    return wordsOf(wordsOf(cleaned).length >= 2 ? cleaned : name);
  });
  const start = names[0]!;
  let length = 0;
  while (
    length < start.length &&
    names.every(
      (words) => words[length]?.toLowerCase() === start[length]!.toLowerCase(),
    )
  )
    length += 1;
  const head = start.slice(0, length);

  const keys = differingGroupFactKeys(members.map(({ facts }) => facts));
  const shared = members
    .map(({ facts }, index) =>
      wordsOf(
        withoutValues(
          names[index]!.slice(length).join(" "),
          keys.flatMap((key) => facts[key]?.value ?? []),
        ),
      ),
    )
    .reduce(sharedWords);

  if (tidyTitle(head).length >= 2) {
    const tail = /[,(–—]$/u.test(head.at(-1)!) ? [] : titleTail(shared);
    return tidyTitle([...head, ...tail]);
  }
  const title = tidyTitle(shared);
  if (wordsOf(title).length >= 3) return title;
  return members
    .map(({ name }) => name)
    .reduce((a, b) => (b.length < a.length ? b : a));
}
