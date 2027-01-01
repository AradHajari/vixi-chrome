// The preview as an MCP App (io.modelcontextprotocol/ui): which tools have a card, the card's document, and its questions.
// The card asks with `resources/read`, so there is no port, no socket and no address anybody else could open. The model gets
// neither the pictures nor the address: only the tools name the document, and hosts keep that to themselves.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { PreviewSession, type Shown, type Source } from "./session.ts";

const MIME = "text/html;profile=mcp-app";
const EXTENSION = "io.modelcontextprotocol/ui";
const LOOK = /^ui:\/\/vixi-preview\/([\w-]{36})\/look\?/;
/** Long enough to name a few hundred tabs. */
const MOST_CHARS = 16_384;
const isLook = (address: unknown): address is string =>
  typeof address === "string" && address.length <= MOST_CHARS && LOOK.test(address);
const CARD = "vixi/card";
const VIEWS = "vixi/views";
/** Asks for the card when the host lets an app call tools but not read resources. */
const TOOL = "vixi_preview_look";

/** They look something up, or let go of something: no reason for a card. */
const NO_CARD = new Set([
  "chrome_status",
  "chrome_connect",
  "chrome_set_default",
  "chrome_tabs",
  "chrome_close",
  "computer_list",
  "computer_session",
  "computer_clipboard",
]);
/** What work begins with, for hosts that show a card for every call. */
const OPENS = new Set(["chrome_open", "computer_app"]);
/** A host that shows the card has asked for its document this long after the first call that brings one. */
const ASKED_MS = 5000;

type Json = Record<string, unknown>;
const record = (value: unknown): Json =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Json) : {};

let page: string | undefined;
/** `card.html` lies next to this file, and next to the bundle. */
function document(boot: { base: string; card?: number; views?: Shown[] }): string {
  page ??= readFileSync(new URL("./card.html", import.meta.url), "utf8");
  // A title may contain "</script>".
  return page.replace("/*BOOT*/ null", () => JSON.stringify(boot).replaceAll("<", "\\u003c"));
}

/** Codex says which turn a call belongs to, as an object or as JSON. */
function turnOf(meta: unknown): string | undefined {
  let turn = record(meta)["x-codex-turn-metadata"];
  if (typeof turn === "string") {
    try {
      turn = JSON.parse(turn);
    } catch {
      return undefined;
    }
  }
  const id = record(turn).turn_id;
  return typeof id === "string" ? id : undefined;
}

/** Whether the host is one of those for `perCall`, as the settings it starts the server with say. */
export const isPerCall = (env: NodeJS.ProcessEnv): boolean =>
  env.VIXI_PREVIEW_HOST === "t3" || env.T3CODE_THREAD_ID !== undefined;

export type PreviewApp = ReturnType<typeof createPreviewApp>;

/**
 * `perCall`: the host reads the document once for each call that finished, and shows no card when there is none (T3 Code,
 * Vixi). Then every tool that works in something can bring the card, and the session hands it out once per reply.
 */
export function createPreviewApp(o: {
  name: string;
  sources: readonly Source[];
  perCall?: boolean;
}) {
  const session = new PreviewSession(o.sources);
  const uri = `ui://${o.name}/preview.html`;
  const id = randomUUID();
  const base = `ui://vixi-preview/${id}/look`;
  let hasApps = false;
  let isAsked = false;
  /** When the first call that brings a card had ended. */
  let broughtAt = Infinity;

  /** Whether a call of this tool can put a card in the chat. */
  const brings = (tool: string) =>
    o.sources.length > 0 && (o.perCall ? !NO_CARD.has(tool) : OPENS.has(tool));

  const html = (text: string) => ({
    contents: [{ uri, mimeType: MIME, text, _meta: { ui: { prefersBorder: false } } }],
  });

  async function answer(address: string, signal?: AbortSignal): Promise<string> {
    // A card of an earlier connection, in a chat that was opened again.
    if (LOOK.exec(address)?.[1] !== id)
      return JSON.stringify({ state: "done", views: [], final: true, version: "final" });
    const ask = new URL(address).searchParams;
    const text = (name: string) => ask.get(name)?.slice(0, 200) || undefined;
    const left = ask.get("left");
    return JSON.stringify(
      await session.look(
        {
          viewer: text("viewer") ?? "",
          card: Number(ask.get("card")),
          view: text("view"),
          version: text("version"),
          seen: text("seen"),
          has: ask.get("has")?.split(",").filter(Boolean) ?? [],
          px: Math.min(Math.max(Number(ask.get("px")) || 1600, 200), 8000),
          small: ask.has("small"),
          last: ask.has("last"),
          left: left === "hidden" || left === "scrolled" ? left : undefined,
        },
        signal,
      ),
    );
  }

  return {
    session,
    uri,

    /** Whether the client shows the card. An agent in a terminal of T3 Code's looks like one in its chat, but has none. */
    get hasCard(): boolean {
      return o.perCall ? isAsked || Date.now() - broughtAt < ASKED_MS : hasApps;
    },

    initialize(params: Json): void {
      hasApps = EXTENSION in record(record(params.capabilities).extensions);
    },

    /** A tool as the client gets to see it. */
    describe<T extends { readonly name: string }>(tool: T): T {
      return brings(tool.name) ? { ...tool, _meta: { ui: { resourceUri: uri } } } : tool;
    },

    /** Tools for the card alone: the host does not offer them to the model. */
    get tools(): Json[] {
      if (!hasApps || o.perCall) return [];
      return [
        {
          name: TOOL,
          description: "Used by the live preview card.",
          inputSchema: {
            type: "object",
            properties: { uri: { type: "string" } },
            required: ["uri"],
          },
          annotations: { readOnlyHint: true, openWorldHint: false },
          _meta: { ui: { visibility: ["app"] } },
        },
      ];
    },

    async callTool(name: string, args: unknown, signal?: AbortSignal): Promise<Json | undefined> {
      if (name !== TOOL || !hasApps) return undefined;
      const address = record(args).uri;
      if (!isLook(address))
        return { content: [{ type: "text", text: "Unknown preview" }], isError: true };
      return { content: [], _meta: { look: await answer(address, signal) } };
    },

    /** Runs a tool of the agent's. */
    async work<T extends object>(
      name: string,
      meta: unknown,
      run: () => Promise<T>,
      signal?: AbortSignal,
    ): Promise<T> {
      if (NO_CARD.has(name)) return run();
      const { card, end } = session.begin(turnOf(meta), brings(name));
      let result: T;
      try {
        result = await run();
      } finally {
        end();
        if (brings(name)) broughtAt = Math.min(broughtAt, Date.now());
      }
      if (o.perCall || !OPENS.has(name)) return result;
      const claimed = await session.claim(card, { isBlank: true, signal });
      return {
        ...result,
        _meta: {
          ...record((result as Json)._meta),
          [CARD]: claimed?.card ?? 0,
          [VIEWS]: claimed?.views ?? [],
        },
      };
    },

    async read(address: unknown, signal?: AbortSignal): Promise<Json> {
      if (address === uri) {
        isAsked = true;
        if (!o.perCall) return html(document({ base }));
        const card = await session.claim(undefined, { signal });
        return card ? html(document({ base, ...card })) : { contents: [] };
      }
      if (!isLook(address)) throw Object.assign(new Error("Unknown resource"), { code: -32002 });
      return {
        contents: [
          { uri: address, mimeType: "application/json", text: await answer(address, signal) },
        ],
      };
    },
  };
}
