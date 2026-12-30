import { TEXT_WHITESPACE, trimText } from "~/lib/text-whitespace";

const whitespace = new RegExp(`[${TEXT_WHITESPACE}]+`, "g");

/**
 * Lowercases like PostgreSQL's `lower`, one character at a time: `İ` becomes a
 * plain `i` and `Σ` never takes its word-final form.
 */
const lowerCase = (text: string): string =>
  Array.from(text, (char) => (char === "İ" ? "i" : char.toLowerCase())).join(
    "",
  );

export const normalizeSearchText = (text: string): string =>
  lowerCase(trimText(text).replace(whitespace, " "));
