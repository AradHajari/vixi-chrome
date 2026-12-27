import { afterAll, beforeAll, expect, it } from "vitest";
import type { Look, Seen } from "../src/preview/session";
import { startSite, startVixi, textOf } from "./harness";

// Looking at the tabs an agent works in, in a real browser: what the live preview shows, and what it must not do.
let site: Awaited<ReturnType<typeof startSite>>;
let app: Awaited<ReturnType<typeof startVixi>>;
beforeAll(async () => {
  [site, app] = await Promise.all([startSite(), startVixi()]);
});
afterAll(async () => {
  await app?.close();
  await site?.close();
});

const open = async (page: string) => {
  const r = await app.ok("chrome_open", { url: `${site.origin}/${page}` });
  return JSON.parse(textOf(r)).tab as string;
};
const viewOf = async (title: string) => {
  const view = (await app.srv.source.views()).find((v) => v.title === title);
  if (!view) throw new Error(`no view ${title}`);
  return view.id;
};
const { signal } = new AbortController();
const live = (look: Look) => {
  if (look.state !== "live") throw new Error(`it is ${look.state}`);
  return look;
};

it("sends a background tab at the rate it changes, then every pixel once it is still", async () => {
  await open("moving");
  await new Promise((r) => setTimeout(r, 500));
  const id = await viewOf("Moving");
  await app.ok("chrome_act", { kind: "click", name: "Start or stop" });
  let seen: Seen | undefined;
  let frames = 0;
  const start = Date.now();
  while (Date.now() - start < 3000) {
    const look = live(await app.srv.source.look(id, seen, 1000, signal));
    seen = { hash: look.hash, sharp: look.sharp };
    if (look.picture) frames++;
  }
  expect(frames).toBeGreaterThan(15);
  await app.ok("chrome_act", { kind: "click", name: "Start or stop" });
  let last: Look | undefined;
  for (let i = 0; i < 40 && !(last?.state === "live" && last.sharp && !last.picture); i++) {
    last = live(await app.srv.source.look(id, seen, 1000, signal));
    if (last.state === "live") seen = { hash: last.hash, sharp: last.sharp };
  }
  expect(last).toMatchObject({ state: "live", sharp: true });
});
