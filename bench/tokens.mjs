// One neutral tokenizer for every tool, so the comparison is about payload size, not which model reads it.
// o200k_base is a public BPE; Claude's tokenizer differs, but ratios between tools stay comparable.
import { getEncoding } from "js-tiktoken";

const enc = getEncoding("o200k_base");
export const countTokens = (text) => enc.encode(text).length;

/** Tokens a client sends the model for a tool list: names, descriptions and input schemas (and the server instructions). */
export function toolListTokens(tools, instructions = "") {
  const shown = tools.map(({ name, description, inputSchema }) => ({
    name,
    description,
    inputSchema,
  }));
  return countTokens(JSON.stringify(shown)) + (instructions ? countTokens(instructions) : 0);
}

/** Tokens of a tool result's text parts (images are reported separately: their cost is per pixel, not per byte). */
export function resultTokens(result) {
  return (result?.content ?? [])
    .filter((c) => c.type === "text")
    .reduce((n, c) => n + countTokens(c.text), 0);
}
