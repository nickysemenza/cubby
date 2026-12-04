import { TEXT_WHITESPACE, trimText } from "~/lib/text-whitespace";

const whitespace = new RegExp(`[${TEXT_WHITESPACE}]+`, "g");

export const normalizeSearchText = (text: string): string =>
  trimText(text).replace(whitespace, " ").toLowerCase();
