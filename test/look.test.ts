// What the live preview's eyes send, with a browser whose pictures weigh what the test says.
import { beforeEach, expect, it, vi } from "vitest";
import type { ToolContext } from "../src/background/dispatcher";
import type { ToolDeps } from "../src/background/tools/common";
import { lookTools } from "../src/background/tools/look";

const MEGA = 1_000_000;
/** The size of a picture, by its quality. */
let size: (quality: number | "png") => number;
const asked: Array<number | "png"> = [];

const tab = { id: 7, url: "https://shop.example/", width: 1200, incognito: false };
const deps = {
  workspace: {
    load: async () => undefined,
    stateOf: () => "active",
    isBare: () => false,
    isBusy: () => false,
    turns: 0,
  },
  cdp: {
    hasLog: () => false,
    isAttached: () => true,
    peek: async (_id: number, _method: string, p: { format: string; quality?: number }) => {
      const quality = p.quality ?? "png";
      asked.push(quality);
      return { data: String(quality).padEnd(size(quality), "x") };
    },
  },
} as unknown as ToolDeps;
const look = (args: object = {}) =>
  lookTools(deps)["browser.look"]!({ tab: 7, ms: 0, ...args }, {
    signal: new AbortController().signal,
  } as ToolContext) as Promise<{ hash: string; sharp: boolean; mime?: string; data?: string }>;

beforeEach(() => {
  asked.length = 0;
  vi.stubGlobal("chrome", { tabs: { get: async () => tab } });
});

it("sends a picture at the best quality that is not too large", async () => {
  size = () => MEGA;
  expect(await look()).toMatchObject({ state: "live", mime: "image/jpeg", width: 1200 });
  expect(asked).toEqual([90]);
  asked.length = 0;
  size = (quality) => (quality === 40 ? 2 * MEGA : 4 * MEGA);
  const { hash, data } = await look();
  expect(asked).toEqual([90, 70, 40]);
  expect(data).toMatch(/^40x/);
  // It is the same tab, whatever the quality of its picture.
  asked.length = 0;
  expect(await look({ hash })).toEqual({ state: "live", hash, sharp: false });
  expect(asked).toEqual([90]);
});

it("says that a tab has changed when every picture of it is too large", async () => {
  size = () => 4 * MEGA;
  const answer = await look();
  expect(answer).toMatchObject({ state: "live", sharp: false });
  expect(answer.data).toBeUndefined();
});
