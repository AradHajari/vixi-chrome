// Iframes: the page agent runs in every frame; this stitches their outlines into the top frame's, and works out where a
// frame sits in the top viewport (so a trusted click on `f3:e12` lands on the right pixel).
//
// How a frame is matched to its <iframe> element without webNavigation: the agent in each frame answers a postMessage
// ping from its parent with a random key (frames()), and the parent matches `event.source` with each iframe's
// contentWindow. Each frame reports its own key and its children's (key, ref, rect), which gives the tree and offsets.
import { redactUrl } from "../../shared/redact";
import { ToolError } from "../dispatcher";
import { agentCall, agentCallAll } from "./page";

export interface ChildInfo {
  key: string | null;
  ref: string;
  src: string;
  name: string;
  title: string;
  x: number;
  y: number;
  width: number;
  height: number;
  hidden: boolean;
  /** The keyboard's focus is in it (or was, when its page last had the focus). */
  focused: boolean;
}
export interface FrameInfo {
  frameId: number;
  key: string;
  url: string;
  title: string;
  top: boolean;
  children: ChildInfo[];
}

export async function listFrames(tabId: number): Promise<FrameInfo[]> {
  const rows = await agentCallAll<{
    key: string;
    url: string;
    title: string;
    top: boolean;
    children: ChildInfo[];
  }>(tabId, "frames", { wait_ms: 160 });
  return rows.map((r) => ({ frameId: r.frameId, ...r.result }));
}

interface Link {
  parent: FrameInfo;
  child: ChildInfo;
  frame: FrameInfo;
}

/** The address an iframe was given, in full. */
function addressOf(src: string, base: string): string | null {
  try {
    return src ? new URL(src, base).href : null;
  } catch {
    return null;
  }
}

/** child frame key -> (parent frame, its <iframe> info). Frames whose handshake failed are matched by URL as a fallback. */
function links(frames: FrameInfo[]): Map<number, Link> {
  const byKey = new Map(frames.map((f) => [f.key, f]));
  const out = new Map<number, Link>();
  // A page can have one of its frames repeat the key of another. Then neither is placed: a click must not go to the wrong one.
  const claims = new Map<string, number>();
  for (const { key } of frames.flatMap((p) => p.children))
    if (key) claims.set(key, (claims.get(key) ?? 0) + 1);
  for (const p of frames) {
    for (const c of p.children) {
      const f = c.key && claims.get(c.key) === 1 ? byKey.get(c.key) : undefined;
      if (f) out.set(f.frameId, { parent: p, child: c, frame: f });
    }
  }
  // By address only when that leaves no doubt: one iframe that did not answer, and one frame that nobody spoke for.
  const silent = frames.flatMap((parent) =>
    parent.children
      .filter((child) => !child.key)
      .map((child) => ({ parent, child, url: addressOf(child.src, parent.url) })),
  );
  const unplaced = frames.filter((f) => !f.top && !out.has(f.frameId) && !claims.has(f.key));
  for (const { url, ...link } of silent) {
    const [frame, another] = unplaced.filter((f) => f.url === url);
    if (frame && !another && silent.filter((s) => s.url === url).length === 1)
      out.set(frame.frameId, { ...link, frame });
  }
  return out;
}

/** The iframes around a frame, the innermost first; null when the frame cannot be placed. */
function iframesAround(frames: FrameInfo[], frameId: number): Link[] | null {
  const placed = links(frames);
  const chain: Link[] = [];
  for (let at = frameId; at !== 0; at = chain.at(-1)!.parent.frameId) {
    const link = placed.get(at);
    if (!link || chain.length === 8) return null;
    chain.push(link);
  }
  return chain;
}

const isFrame = (tag: string | undefined) => tag === "iframe" || tag === "frame";

/** The frame that gets what is typed: focus in an iframe shows from outside only as focus on the iframe itself. */
export async function focusedFrame(tabId: number): Promise<number> {
  const inner = links(await listFrames(tabId));
  let at = 0;
  for (let depth = 0; depth < 8; depth++) {
    const next = [...inner].find(([, l]) => l.parent.frameId === at && l.child.focused);
    if (!next) break;
    at = next[0];
  }
  return at;
}

/** The innermost frame under a point of the top viewport, and where the point is in that frame. */
export async function frameUnder(
  tabId: number,
  x: number,
  y: number,
): Promise<{ frameId: number; x: number; y: number }> {
  const at = { frameId: 0, x, y };
  let inner: ReturnType<typeof links> | null = null;
  for (let depth = 0; depth < 8; depth++) {
    const hit = await agentCall<{ ref?: string; tag?: string }>(
      tabId,
      "at",
      { x: at.x, y: at.y, ref: true },
      at.frameId,
    );
    if (!isFrame(hit.tag)) break;
    inner ??= links(await listFrames(tabId));
    const next = [...inner].find(
      ([, l]) => l.parent.frameId === at.frameId && l.child.ref === hit.ref,
    );
    if (!next) break;
    at.frameId = next[0];
    at.x -= next[1].child.x;
    at.y -= next[1].child.y;
  }
  return at;
}

/** A point of a sub-frame as seen from each document around it, up to the page itself, with the iframe it should be in there. */
export type Outward = Array<{ frameId: number; iframe: string; x: number; y: number }>;

/**
 * Where a point of a sub-frame is in the pages around it, the page itself last. Unless `still`, each is scrolled so that the
 * point can be seen in it.
 */
export async function outward(
  tabId: number,
  frameId: number,
  { x, y }: { x: number; y: number },
  still = false,
): Promise<Outward> {
  const chain = iframesAround(await listFrames(tabId), frameId);
  if (!chain)
    throw new ToolError("no_element", `frame f${frameId} is gone, or cannot be placed on the page`);
  const points: Outward = [];
  for (const { parent, child } of chain) {
    const at = {
      x: Math.round((x + child.x) * 100) / 100,
      y: Math.round((y + child.y) * 100) / 100,
    };
    ({ x, y } = still
      ? at
      : await agentCall<typeof at>(tabId, "reveal", { ref: child.ref, ...at }, parent.frameId));
    points.push({ frameId: parent.frameId, iframe: child.ref, x, y });
  }
  return points;
}

const IFRAME_LINE = /^(\s*)- iframe\b.*\[ref=(e\d+)\] \(contents not included\)\s*$/;

/** Prefix every ref in a sub-frame's outline with `f<id>:` and indent it under its iframe line. */
function indentFrame(lines: string[], frameId: number, pad: string): string[] {
  return lines.map((l) => pad + l.replace(/\[ref=(e\d+)\]/g, `[ref=f${frameId}:$1]`));
}

/** Top-frame snapshot with each readable iframe's outline inlined below its `- iframe` line. */
export async function snapshotWithFrames(
  tabId: number,
  top: { snapshot: string; truncated: boolean; iframes?: number },
  maxChars: number,
  opts: { filter?: string; depth?: number } = {},
): Promise<{ snapshot: string; truncated: boolean; frames: number }> {
  if (!top.iframes || !top.snapshot.split("\n").some((l) => IFRAME_LINE.test(l))) {
    return { snapshot: top.snapshot, truncated: top.truncated, frames: 0 };
  }
  const frames = await listFrames(tabId);
  const topInfo = frames.find((f) => f.top) ?? frames.find((f) => f.frameId === 0);
  if (!topInfo) return { snapshot: top.snapshot, truncated: top.truncated, frames: 0 };
  const linked = [...links(frames).values()];
  let budget = maxChars - top.snapshot.length;
  let used = 0;
  let truncated = top.truncated;

  const expand = async (snapshot: string, owner: FrameInfo, depth: number): Promise<string[]> => {
    const out: string[] = [];
    for (const line of snapshot.split("\n")) {
      const m = IFRAME_LINE.exec(line);
      if (!m) {
        out.push(line);
        continue;
      }
      const child = owner.children.find((c) => c.ref === m[2]);
      const link = child
        ? linked.find((l) => l.parent.frameId === owner.frameId && l.child.ref === child.ref)
        : undefined;
      if (!child || !link || child.hidden || depth >= 3 || budget < 400) {
        out.push(
          line.replace(
            "(contents not included)",
            child?.hidden
              ? "(hidden or empty frame)"
              : depth >= 3
                ? "(nested too deep)"
                : budget < 400
                  ? "(skipped: output limit)"
                  : "(contents not readable)",
          ),
        );
        continue;
      }
      let sub: { snapshot: string; truncated: boolean };
      try {
        sub = await agentCall(
          tabId,
          "snapshot",
          {
            max_chars: Math.min(budget, 12_000),
            ...(opts.filter ? { filter: opts.filter } : {}),
            ...(opts.depth != null ? { depth: opts.depth } : {}),
          },
          link.frame.frameId,
        );
      } catch {
        out.push(line.replace("(contents not included)", "(contents not readable)"));
        continue;
      }
      const inner = (await expand(sub.snapshot, link.frame, depth + 1)).filter((l) => l.trim());
      if (!inner.length) {
        out.push(line.replace("(contents not included)", "(empty frame)"));
        continue;
      }
      used += inner.join("\n").length;
      budget -= inner.join("\n").length;
      truncated = truncated || sub.truncated;
      // The frame's address once, without its query: the iframe's own src= would repeat it.
      out.push(
        line
          .replace(/ src=\S+/, "")
          .replace(
            "(contents not included)",
            `[frame=f${link.frame.frameId}] ${frameAddress(link.frame.url)}`,
          ),
      );
      out.push(...indentFrame(inner, link.frame.frameId, m[1]! + "  "));
    }
    return out;
  };
  const lines = await expand(top.snapshot, topInfo, 0);
  return { snapshot: lines.join("\n"), truncated, frames: used > 0 ? 1 : 0 };
}

/** Page text plus the text of each visible sub-frame, under `--- frame f3 (url) ---` headers. Frames get their own share of the budget. */
export async function textWithFrames(
  tabId: number,
  topText: string,
  maxChars: number,
): Promise<{ text: string; truncated: boolean }> {
  const frames = await listFrames(tabId);
  const subs = frames.filter((f) => f.frameId !== 0 && !f.top);
  const parts: string[] = [];
  let used = 0;
  const share = Math.max(1500, Math.min(12_000, Math.floor(maxChars * 0.3)));
  const linked = links(frames);
  for (const f of subs) {
    const link = linked.get(f.frameId);
    if (!link || link.child.hidden || link.child.width * link.child.height < 400) continue;
    if (used >= share) break;
    try {
      const t = await agentCall<{ text: string }>(
        tabId,
        "text",
        { max_chars: Math.min(4000, share - used) },
        f.frameId,
      );
      if (!t.text.trim()) continue;
      const block = `\n\n--- frame f${f.frameId} (${redactUrl(f.url)}) ---\n${t.text}`;
      parts.push(block);
      used += block.length;
    } catch {
      /* unreadable frame */
    }
  }
  if (!parts.length) return { text: topText, truncated: false };
  const room = Math.max(1000, maxChars - used);
  return { text: topText.slice(0, room) + parts.join(""), truncated: topText.length > room };
}

function frameAddress(url: string): string {
  try {
    const u = new URL(url);
    return /^https?:$/.test(u.protocol) ? (u.origin + u.pathname).slice(0, 200) : u.protocol;
  } catch {
    return redactUrl(url).slice(0, 200);
  }
}
