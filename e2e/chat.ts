// A chat that shows MCP Apps the way T3 Code does: it reads a tool's document after each finished call, mounts what it gets
// in a sandboxed frame (fixtures/chat.html), passes the frame's questions on, and keeps every frame between 80 and 2000 px high.
import type { FrameLocator, Page } from "playwright";
import { type startVixi, until } from "./harness";

type Vixi = Awaited<ReturnType<typeof startVixi>>;
type Json = Record<string, any>;

/**
 * Opens the overview. The card gets nothing of a click that comes just as its frame moves, because one above it has become a
 * line: Chrome still has the frame in its old place.
 */
export async function showAll(card: FrameLocator): Promise<void> {
  await until(async () => {
    if (await card.locator("#grid").isVisible()) return true;
    await card.locator("#count").click();
    return card.locator("#grid").isVisible();
  });
}

export async function startChat(app: Vixi, origin: string) {
  let ids = 1000;
  let problem: string | false = false;
  let isLost = false;
  let asked = 0;
  let blind: string | undefined;
  type Change = (answer: Json, query: URLSearchParams) => Json | Promise<Json>;
  let change: Change | undefined;
  let silence: Promise<void> | undefined;
  let speak = () => {};
  const request = async (method: string, params: Json): Promise<Json> => {
    if (problem) throw new Error(problem);
    if (params.uri?.includes("/look?")) {
      asked++;
      await silence;
      // What a server says that knows nothing of the card: it has been started again.
      if (isLost) params = { uri: params.uri.replace(/[\w-]{36}/, crypto.randomUUID()) };
    }
    const r = (await app.srv.handle({ jsonrpc: "2.0", id: ++ids, method, params })) as Json;
    if (r.error) throw new Error(r.error.message);
    if (blind && params.uri?.includes("/look?")) {
      const { seen, picture, ...answer } = JSON.parse(r.result.contents[0].text);
      if (answer.views.find(({ id }: Json) => id === answer.view)?.title === blind)
        r.result.contents[0].text = JSON.stringify(answer);
    }
    if (change && params.uri?.includes("/look?")) {
      let answer = JSON.parse(r.result.contents[0].text);
      // What the card of an earlier reply gets is the last it is told.
      if (!answer.final) answer = await change(answer, new URL(params.uri).searchParams);
      r.result.contents[0].text = JSON.stringify(answer);
    }
    return r.result;
  };
  const page: Page = await app.ctx.newPage();
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on(
    "console",
    (m) => m.type() === "error" && !m.location().url.endsWith(".ico") && errors.push(m.text()),
  );
  await page.exposeFunction("read", (uri: string) => request("resources/read", { uri }));
  await page.goto(`${origin}/chat`);
  const { tools } = await request("tools/list", {});
  return {
    page,
    errors,
    card: (n: number) => page.frameLocator("iframe").nth(n),
    count: () => page.locator("iframe").count(),
    /** From now on every question fails with this. */
    down: (value: string | false) => void (problem = value),
    /** From now on the questions are for a server that does not know the card. */
    lost: (on: boolean) => void (isLost = on),
    /** From now on there is no telling what the tab with this title looks like. */
    blind: (title: string | undefined) => void (blind = title),
    /** How many questions the cards have asked. */
    asked: () => asked,
    /** From now on every answer to a card goes through this. */
    change: (by: Change | undefined) => void (change = by),
    /** From now on no question of a card is answered. */
    silent: (on: boolean) => {
      speak();
      silence = on ? new Promise((resolve) => (speak = resolve)) : undefined;
    },
    /** The chat is closed and opened: the card begins anew, with the document it had. */
    again: (n: number) =>
      page
        .locator("iframe")
        .nth(n)
        .evaluate((frame: HTMLIFrameElement) => void (frame.srcdoc += " ")),
    /** One call of the agent's, and the card that comes with it, if one does. */
    async call(name: string, args: Json, turn?: string): Promise<Json> {
      const _meta = turn ? { "x-codex-turn-metadata": { turn_id: turn } } : {};
      const result = await request("tools/call", { name, arguments: args, _meta });
      const uri = tools.find((t: Json) => t.name === name)?._meta?.ui?.resourceUri;
      const document = uri && (await request("resources/read", { uri })).contents[0]?.text;
      if (document)
        await page.evaluate(([d, r]) => (window as any).mount(d, r), [document, result] as const);
      return result;
    },
  };
}
