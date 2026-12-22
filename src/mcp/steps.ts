// What a batch answers. A model reads a result again with every call that follows, and most steps have only "done" to say:
// those are just named, in order. Left out is what goes without saying, and what the step's own arguments already said.
import { isDeepStrictEqual } from "node:util";

import type { Content } from "./mcp";

type Args = Record<string, unknown>;

const DONE = new Set([
  "clicked",
  "typed",
  "pressed",
  "hovered",
  "selected",
  "dragged",
  "drawn",
  "set",
  "found",
  "ok",
]);
/** How long it waited, which mouse buttons a press leaves down, and the usual way to drag. */
const obvious = (key: string, value: unknown) =>
  key === "waited_ms" || key === "buttons" || (key === "mode" && value === "pointer");

/** `steps` as they were sent to the extension; `results` as it answered them. Pictures are for `images`, in order. */
export function briefSteps(
  steps: readonly Args[],
  results: readonly Args[],
  images: Content[] = [],
): unknown[] {
  return results.map((r, i) => {
    const name = String(r.tool).replace(/^browser\./, "");
    if (r.ok !== true) return { [name]: { error: r.error } };
    if (!r.result || typeof r.result !== "object" || Array.isArray(r.result))
      return r.result == null ? name : { [name]: r.result };
    const asked = (steps[i]?.args ?? {}) as Args;
    const { data, mime, ...said } = r.result as Args;
    if (typeof data === "string" && typeof mime === "string")
      images.push({ type: "image", data, mimeType: mime });
    const news = Object.entries(said).filter(
      ([key, value]) =>
        !(value === true && DONE.has(key)) &&
        !obvious(key, value) &&
        !isDeepStrictEqual(asked[key], value),
    );
    return news.length ? { [name]: Object.fromEntries(news) } : name;
  });
}
