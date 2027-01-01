// The rules of the live preview, with sources that do as they are told.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createPreviewApp } from "../src/preview/app";
import {
  type Ask,
  type Look,
  PreviewSession,
  type Source,
  type View,
  type Wish,
} from "../src/preview/session";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

/** A source with a set of tabs, each showing `pictures.get(id)`. */
class Tabs implements Source {
  list: View[] = [];
  closed: string[] = [];
  pictures = new Map<string, string>();
  looks = 0;
  /** What was asked for last. */
  px = 0;
  /** Set: the next look waits for it. */
  gate: Promise<void> | undefined;
  isSilent = false;
  doing: string | undefined;

  use(id: string, title = id, picture = id): void {
    this.closed = this.closed.filter((one) => one !== id);
    this.list = this.list.filter((view) => view.id !== id);
    this.list.push({ id, kind: "tab", title, at: Date.now(), state: "live" });
    this.pictures.set(id, picture);
  }
  set(id: string, state: View["state"]): void {
    this.list = this.list.map((view) => (view.id === id ? { ...view, state } : view));
  }
  close(id: string): void {
    this.drop(id);
    this.closed.push(id);
    this.pictures.delete(id);
  }
  /** Vixi has let go of it: it is there, but the user's. */
  drop(id: string): void {
    this.list = this.list.filter((view) => view.id !== id);
  }

  async views() {
    if (this.isSilent) return new Promise<never>(() => undefined);
    return { views: this.list, closed: this.closed };
  }
  async look(id: string, { seen, ms, px }: Wish): Promise<Look> {
    this.px = px;
    this.looks++;
    if (this.isSilent) return new Promise<never>(() => undefined);
    let data = this.pictures.get(id)!;
    await this.gate;
    for (const end = Date.now() + ms; seen?.hash === data && Date.now() < end;) {
      await new Promise((r) => setTimeout(r, 40));
      data = this.pictures.get(id)!;
    }
    if (data === undefined) return { state: "gone" };
    const picture = seen?.hash === data ? undefined : jpeg(data);
    const doing = this.doing ? { doing: this.doing } : {};
    return { state: "live", hash: data, sharp: false, ...(picture ? { picture } : {}), ...doing };
  }
}

const start = () => {
  const tabs = new Tabs();
  const session = new PreviewSession([tabs]);
  /** One call of the agent's in the tab. */
  const work = async (id: string, turn?: string, title?: string) => {
    const { end } = session.begin(turn, true);
    await vi.advanceTimersByTimeAsync(5);
    tabs.use(id, title);
    end();
  };
  return { tabs, session, work };
};
/** What a promise resolves with, with the clock moved on for as long as that takes. */
async function settle<T>(promise: Promise<T>): Promise<T> {
  let isDone = false;
  void promise.finally(() => (isDone = true)).catch(() => undefined);
  for (let i = 0; i < 1000 && !isDone; i++) await vi.advanceTimersByTimeAsync(10);
  return promise;
}
const jpeg = (data: string) => ({ mime: "image/jpeg" as const, data });
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const ask = (more: Partial<Ask> = {}): Ask => ({ viewer: "a", card: 1, ...more });

it("hands out one card per turn, once there is something to see", async () => {
  const { tabs, session, work } = start();
  expect(await settle(session.claim())).toBeUndefined();
  const { end } = session.begin("1", true);
  expect(await settle(session.claim())).toBeUndefined();
  tabs.use("t", "Tab");
  end();
  const views = [{ id: "t", kind: "tab", title: "Tab" }];
  expect(await settle(session.claim())).toEqual({ card: 1, views });
  await work("t", "1");
  expect(await settle(session.claim())).toBeUndefined();
  await work("t", "2");
  expect((await settle(session.claim()))?.card).toBe(2);
});

it("gives a card to one of two calls that ask at the same time", async () => {
  const { session, work } = start();
  await work("t", "1");
  const claims = await settle(Promise.all([session.claim(), session.claim()]));
  expect(claims.filter(Boolean)).toHaveLength(1);
});

it("does not give the next turn's card to a call of the last one", async () => {
  const { session, work } = start();
  await work("t", "1");
  const late = session.claim();
  const next = work("t", "2");
  expect(await settle(late)).toBeUndefined();
  await next;
  expect((await settle(session.claim()))?.card).toBe(2);
});

it("stays with a card when one call does not say its turn", async () => {
  const { session, work } = start();
  await work("t", "1");
  expect((await settle(session.claim()))?.card).toBe(1);
  await work("t");
  await work("t", "1");
  expect(await settle(session.claim())).toBeUndefined();
});

it("brings the card when a call goes on to something else in a window that was private", async () => {
  const { tabs, session, work } = start();
  const look = vi.spyOn(tabs, "look").mockResolvedValue({ state: "private" });
  await work("a");
  expect(await settle(session.claim())).toBeUndefined();
  // The next one, while its pictures are still remembered as private.
  await vi.advanceTimersByTimeAsync(1000);
  look.mockRestore();
  await work("a");
  expect(await settle(session.claim())).toMatchObject({ card: 1 });
});

it("takes a call that does not say its turn for one of the same reply", async () => {
  const { session, work } = start();
  await work("a", "one");
  const { card } = (await settle(session.claim()))!;
  await vi.advanceTimersByTimeAsync(9000);
  await work("a", "one");
  await settle(session.look({ viewer: "v", card, ms: 0 }));
  await settle(session.look({ viewer: "v", card, left: "scrolled" }));
  await work("a");
  expect(await settle(session.claim())).toBeUndefined();
});

it("without turns: a new card after the work was over, or when the user has scrolled on", async () => {
  const { session, work } = start();
  await work("t");
  expect((await settle(session.claim()))?.card).toBe(1);
  await pass(20_000);
  await work("t");
  expect(await settle(session.claim())).toBeUndefined();
  // Looked at, and still in sight.
  await settle(session.look(ask()));
  await pass(20_000);
  await work("t");
  expect(await settle(session.claim())).toBeUndefined();
  await settle(session.look(ask({ left: "scrolled" })));
  // Another window in front of the chat does not bring them back to the card.
  await settle(session.look(ask({ left: "hidden" })));
  // There has been a pause, so this may be another reply.
  await work("t");
  expect((await settle(session.claim()))?.card).toBe(2);
  // In the same one the user may look elsewhere.
  await settle(session.look(ask({ card: 2, left: "scrolled" })));
  await work("t");
  expect(await settle(session.claim())).toBeUndefined();
  await pass(10_000);
  await work("t");
  expect((await settle(session.claim()))?.card).toBe(3);
  await pass(100_000);
  await work("t");
  expect((await settle(session.claim()))?.card).toBe(4);
});

it("a host that shows a card only for some tools keeps the live one until the next of them", async () => {
  const { session, tabs } = start();
  session.begin("1", true).end();
  tabs.use("t");
  expect((await settle(session.claim(1, { isBlank: true })))?.card).toBe(1);
  session.begin("2", false).end();
  expect((await settle(session.look(ask()))).state).toBe("live");
  session.begin("2", true).end();
  expect(await settle(session.look(ask()))).toMatchObject({ state: "done", final: true });
});

it("goes on with its look, however often an earlier reply's card asks", async () => {
  const { tabs, session, work } = start();
  await work("t", "1");
  await settle(session.claim());
  await settle(session.look(ask()));
  await work("t", "2");
  const { version, seen } = await settle(session.look(ask({ card: 2 })));
  const next = session.look(ask({ card: 2, version, seen }));
  await pass(100);
  const { looks } = tabs;
  for (let i = 0; i < 20; i++)
    expect(await settle(session.look(ask({ viewer: "b" })))).toMatchObject({ final: true });
  expect(tabs.looks).toBe(looks);
  tabs.pictures.set("t", "other");
  expect((await settle(next)).picture?.data).toBe("other");
});

it("takes whoever has all of them open for there, although that asks only once a second", async () => {
  const { session, work } = start();
  await work("t");
  await settle(session.claim());
  await settle(session.look(ask({ view: "t", small: true })));
  await pass(1100);
  expect(await settle(session.glance())).toMatchObject({ isWatched: true });
  await pass(500);
  expect(await settle(session.glance())).toMatchObject({ isWatched: false });
});

it("answers when something is new, and says nothing new after five seconds", async () => {
  const { tabs, session, work } = start();
  await work("t", "1");
  const first = await settle(session.look(ask()));
  expect(first).toMatchObject({ state: "live", view: "t", picture: { data: "t" } });
  const again = ask({ version: first.version, seen: first.seen });
  const from = Date.now();
  const same = await settle(session.look(again));
  expect(same.picture).toBeUndefined();
  expect(Date.now() - from).toBeGreaterThanOrEqual(5000);
  const next = session.look(again);
  await pass(1000);
  tabs.pictures.set("t", "other");
  await pass(1100);
  expect((await next).picture?.data).toBe("other");
});

it("says what the agent is doing for as long as it does it, and nothing of it once the tab is private", async () => {
  const { tabs, session, work } = start();
  tabs.doing = "Clicking Tea";
  await work("a", "1");
  const first = await settle(session.look(ask()));
  expect(first).toMatchObject({ state: "live", doing: "Clicking Tea" });
  tabs.doing = undefined;
  const next = await settle(session.look(ask({ version: first.version, seen: first.seen })));
  expect(next.doing).toBeUndefined();
  expect(next.picture).toBeUndefined();
  tabs.doing = "Typing in Name";
  const typing = await settle(session.look(ask({ version: next.version, seen: next.seen })));
  expect(typing.doing).toBe("Typing in Name");
  // While there is no telling what happens there, the picture stays and the words go.
  const busy = vi.spyOn(tabs, "look").mockResolvedValue({ state: "busy" });
  const unsure = await settle(session.look(ask({ version: typing.version, seen: typing.seen })));
  expect(unsure).toMatchObject({ state: "live", seen: typing.seen });
  expect(unsure.doing).toBeUndefined();
  busy.mockRestore();
  tabs.set("a", "private");
  const hidden = await settle(session.look(ask({ version: unsure.version, seen: unsure.seen })));
  expect(hidden.state).toBe("private");
  expect(JSON.stringify(hidden)).not.toContain("Typing");
});

it("follows to a tab that looks just like the last one, with its picture", async () => {
  const { tabs, session, work } = start();
  await work("a", "1");
  tabs.pictures.set("a", "blank");
  const first = await settle(session.look(ask()));
  await work("b", "1");
  tabs.pictures.set("b", "blank");
  const { version, seen } = first;
  const next = await settle(session.look(ask({ version, seen })));
  expect(next).toMatchObject({ view: "b", current: "b", picture: { data: "blank" } });
  expect(next.views.map((view) => view.id)).toEqual(["a", "b"]);
});

it("forgets every picture when the user takes over, the one being taken included", async () => {
  const { tabs, session, work } = start();
  await work("t", "1");
  await settle(session.look(ask()));
  let open = () => {};
  tabs.gate = new Promise((resolve) => (open = resolve));
  tabs.pictures.set("t", "secret");
  await pass(1200);
  tabs.set("t", "held");
  const held = await settle(session.look(ask()));
  expect(held).toMatchObject({ state: "held", views: [{ id: "t", hidden: "held" }] });
  expect(held.picture).toBeUndefined();
  open();
  tabs.gate = undefined;
  tabs.pictures.set("t", "after");
  await pass(50);
  tabs.set("t", "live");
  session.begin("1", true).end();
  expect((await settle(session.look(ask()))).picture?.data).toBe("after");
});

it("does not look at a tab the user has, or when nobody asks", async () => {
  const { tabs, session, work } = start();
  await work("t", "1");
  tabs.set("t", "held");
  await settle(session.look(ask()));
  await settle(session.look(ask()));
  expect(tabs.looks).toBe(0);
  tabs.set("t", "live");
  await pass(300);
  await settle(session.look(ask()));
  // The picture that stays has been taken, and that is all.
  await pass(6000);
  const { looks } = tabs;
  await pass(80_000);
  expect(tabs.looks).toBe(looks);
});

it("whoever comes back, or has the next card, never sees what was there before", async () => {
  const { tabs, session, work } = start();
  await work("t", "1");
  await settle(session.look(ask()));
  tabs.pictures.set("t", "later");
  const { looks } = tabs;
  expect((await settle(session.look(ask({ left: "scrolled" })))).picture).toBeUndefined();
  expect(tabs.looks).toBeLessThanOrEqual(looks + 1);
  await pass(4000);
  expect((await settle(session.look(ask()))).picture?.data).toBe("later");
  await work("t", "2");
  tabs.pictures.set("t", "next");
  expect((await settle(session.look(ask({ card: 2 })))).picture?.data).toBe("next");
});

it.each(["a look", "the list"])(
  "whoever comes back after a moment hears first from %s that the user has the tab now",
  async (who) => {
    const { tabs, session, work } = start();
    await work("t", "1");
    expect((await settle(session.look(ask()))).picture).toBeDefined();
    await settle(session.look(ask({ left: "scrolled" })));
    const silent = () => new Promise<never>(() => undefined);
    if (who === "a look") tabs.views = silent;
    tabs.set("t", "held");
    vi.spyOn(tabs, "look").mockImplementation(async () => {
      if (who === "the list") return silent();
      await new Promise((r) => setTimeout(r, 200));
      return { state: "held" };
    });
    await pass(50);
    const answer = await settle(session.look(ask()));
    expect(answer).toMatchObject({ state: "held" });
    expect(answer.picture).toBeUndefined();
  },
);

it("whoever comes back to a tab that looks as before has its picture at once", async () => {
  const { session, work } = start();
  await work("t", "1");
  await settle(session.look(ask()));
  await settle(session.look(ask({ left: "scrolled" })));
  await pass(300);
  const at = Date.now();
  expect((await settle(session.look(ask()))).picture).toEqual(jpeg("t"));
  expect(Date.now() - at).toBeLessThan(100);
});

it("shows nobody a picture from before without having looked again", async () => {
  const { tabs, session, work } = start();
  await work("t");
  await settle(session.claim());
  const small = (more: Partial<Ask> = {}) =>
    settle(session.look(ask({ view: "t", small: true, ...more })));
  const { seen, picture } = await small();
  expect(picture).toEqual(jpeg("t"));
  // It looks as before, which is known at once.
  await pass(1000);
  const at = Date.now();
  expect(await small({ seen })).toMatchObject({ state: "live", seen });
  expect(Date.now() - at).toBeLessThan(100);
  // Something private has been opened in it since the last look.
  await pass(1000);
  const look = vi.spyOn(tabs, "look").mockImplementation(async () => {
    await new Promise((r) => setTimeout(r, 200));
    return { state: "private" };
  });
  for (const had of [undefined, seen]) {
    const hidden = await small({ seen: had });
    expect(hidden).toMatchObject({ state: "private" });
    expect(hidden.picture).toBeUndefined();
  }
  look.mockRestore();
  await pass(300);
  await small();
  expect((await small()).picture).toEqual(jpeg("t"));
});

it("gives nobody the last picture while there is none, but leaves it to who has it", async () => {
  const { tabs, session, work } = start();
  await work("t");
  await settle(session.claim());
  const { seen, version } = await settle(session.look(ask()));
  const look = vi.spyOn(tabs, "look").mockResolvedValue({ state: "busy" });
  void session.look(ask({ seen, version }));
  await pass(1200);
  const other = await settle(session.look(ask({ viewer: "b" })));
  expect(other).toMatchObject({ view: "t" });
  expect([other.seen, other.picture]).toEqual([undefined, undefined]);
  expect(await settle(session.look(ask({ seen })))).toMatchObject({ seen });
  look.mockRestore();
  await pass(200);
  expect((await settle(session.look(ask({ viewer: "b" })))).picture).toEqual(jpeg("t"));
});

it("lets nobody who asks only now and then keep a picture before it has looked again", async () => {
  const { tabs, session, work } = start();
  await work("t");
  await settle(session.claim());
  const { seen, version } = await settle(session.look(ask()));
  const look = vi.spyOn(tabs, "look").mockResolvedValueOnce({ state: "busy" });
  // It has failed once, and the next look finds something private.
  look.mockImplementation(async () => {
    await new Promise((r) => setTimeout(r, 200));
    return { state: "private" };
  });
  void session.look(ask({ seen, version }));
  await pass(1100);
  expect(await settle(session.look(ask({ view: "t", small: true, seen })))).toMatchObject({
    state: "private",
  });
});

it("is about the last of several tabs that one call has used", async () => {
  const { tabs, session, work } = start();
  await work("a");
  await pass(10);
  await work("b");
  const { card } = (await settle(session.claim()))!;
  expect(await settle(session.look(ask({ card })))).toMatchObject({ current: "b" });
  await pass(10);
  tabs.use("b");
  tabs.use("a");
  await pass(300);
  const now = await settle(session.look(ask({ card })));
  expect(now).toMatchObject({ current: "a", view: "a" });
  // The stack does not move for it.
  expect(now.views.map(({ id }) => id)).toEqual(["a", "b"]);
});

it("does not ask again for a sharp picture that is too large to send", async () => {
  const { tabs, session, work } = start();
  await work("t", "1");
  const asked: unknown[] = [];
  tabs.look = async (_id, { seen, ms }) => {
    asked.push(seen?.sharp);
    if (!seen) return { state: "live", hash: "h", sharp: false, picture: jpeg("small") };
    if (seen.sharp) await new Promise((r) => setTimeout(r, ms));
    return { state: "live", hash: "h", sharp: true };
  };
  const { version, seen } = await settle(session.look(ask()));
  expect((await settle(session.look(ask({ version, seen })))).picture).toBeUndefined();
  expect(asked.filter((isSharp) => isSharp === false)).toHaveLength(1);
});

it("keeps asking when a tab has changed and there is no picture of that, and says so", async () => {
  const { tabs, session, work } = start();
  await work("t", "1");
  const first = await settle(session.look(ask()));
  const look = tabs.look.bind(tabs);
  tabs.look = async () => ({ state: "live", hash: "too large to send", sharp: false });
  const { version, seen } = first;
  const later = await settle(session.look(ask({ version, seen })));
  // The card keeps the one it has.
  expect(later).toMatchObject({ state: "lost", seen });
  tabs.look = look;
  tabs.pictures.set("t", "two");
  const next = await settle(session.look(ask({ version: later.version, seen })));
  expect(next).toMatchObject({ state: "live", picture: { data: "two" } });
});

it("waits as long as the asker says, and not at all once that has gone", async () => {
  const { session, work } = start();
  await work("t", "1");
  const { version, seen } = await settle(session.look(ask()));
  const same = ask({ version, seen });
  let from = Date.now();
  await settle(session.look({ ...same, ms: 250 }));
  expect(Date.now() - from).toBeLessThan(300);
  expect((await session.glance()).isWatched).toBe(true);
  const gone = new AbortController();
  from = Date.now();
  const waiting = session.look(same, gone.signal);
  await pass(100);
  gone.abort();
  expect(await settle(waiting)).toMatchObject({ state: "done", views: [] });
  expect(Date.now() - from).toBeLessThan(150);
  expect((await session.glance()).isWatched).toBe(false);
});

it("asks for as many pixels as the largest screen that shows it", async () => {
  const { tabs, session, work } = start();
  await work("t", "1");
  const looking = (viewer: string, px: number) => settle(session.look(ask({ viewer, px })));
  await looking("phone", 1200);
  expect(tabs.px).toBe(1200);
  await looking("desktop", 2400);
  await looking("phone", 1200);
  tabs.pictures.set("t", "two");
  await pass(1200);
  expect(tabs.px).toBe(2400);
  // The large one has gone, and the small one goes on.
  for (let i = 0; i < 5; i++) {
    tabs.pictures.set("t", `more ${i}`);
    await looking("phone", 1200);
    await pass(500);
  }
  expect(tabs.px).toBe(1200);
});

it("shares one loop of pictures between everybody who looks", async () => {
  const { tabs, session, work } = start();
  await work("t", "1");
  const first = await settle(
    Promise.all(["a", "b", "c"].map((viewer) => session.look(ask({ viewer })))),
  );
  expect(first.map((answer) => answer.picture?.data)).toEqual(["t", "t", "t"]);
  expect(tabs.looks).toBeLessThanOrEqual(2);
});

it("keeps the last picture while there is none, and says so after three seconds", async () => {
  const { tabs, session, work } = start();
  tabs.doing = "Clicking Tea";
  await work("t", "1");
  let last = await settle(session.look(ask()));
  tabs.isSilent = true;
  const states = [];
  for (let i = 0; i < 4; i++) {
    last = await settle(session.look(ask({ version: last.version, seen: last.seen })));
    states.push(last.state);
    expect(last.view).toBe("t");
    if (last.state === "lost") expect(last.doing).toBeUndefined();
  }
  expect(states).toContain("lost");
  expect(states).not.toContain("done");
  tabs.isSilent = false;
  await pass(5000);
  expect((await settle(session.look(ask()))).state).toBe("live");
});

it("one source that is silent does not hold up another", async () => {
  const [good, silent] = [new Tabs(), new Tabs()];
  silent.isSilent = true;
  const session = new PreviewSession([silent, good]);
  session.begin("1", true);
  good.use("t");
  const from = Date.now();
  expect((await settle(session.claim()))?.card).toBe(1);
  let last = await settle(session.look(ask()));
  expect(last.picture?.data).toBe("t");
  expect(Date.now() - from).toBeLessThan(1000);
  // Not one picture is late because of it.
  for (let i = 0; i < 40; i++) {
    good.pictures.set("t", `picture ${i}`);
    const at = Date.now();
    last = await settle(session.look(ask({ version: last.version, seen: last.seen })));
    expect(last.picture?.data).toBe(`picture ${i}`);
    expect(Date.now() - at).toBeLessThan(100);
  }
});

it("drops a view that a look finds gone, whatever the list still says, until it is used again", async () => {
  const { tabs, session, work } = start();
  await work("one");
  await work("two");
  await settle(session.look(ask()));
  const look = vi.spyOn(tabs, "look").mockResolvedValue({ state: "gone" });
  tabs.pictures.set("two", "changed");
  await pass(1100);
  look.mockRestore();
  const answer = await settle(session.look(ask()));
  expect(answer.views.map(({ id }) => id)).toEqual(["one"]);
  await pass(10);
  await work("two");
  const next = await settle(session.look(ask()));
  expect(next.views.map(({ id }) => id)).toEqual(["one", "two"]);
});

it("a question for the card that was taken back leaves it for the next one", async () => {
  const { tabs, session, work } = start();
  await work("t");
  const cancel = new AbortController();
  const claim = session.claim(1, { signal: cancel.signal });
  cancel.abort();
  expect(await settle(claim)).toBeUndefined();
  tabs.set("t", "held");
  const before = Date.now();
  // Nothing to wait for while the user has it.
  expect(await settle(session.claim())).toBeUndefined();
  expect(Date.now() - before).toBeLessThan(500);
  tabs.set("t", "live");
  expect((await settle(session.claim()))?.card).toBe(1);
});

it("forgets a picture soon after the last question, also while the next one is being taken", async () => {
  const { tabs, session, work } = start();
  await work("t");
  await settle(session.look(ask()));
  tabs.gate = new Promise(() => undefined);
  await pass(3100);
  tabs.gate = undefined;
  const asked = session.look(ask({ version: "x", seen: "t.t" }));
  await pass(1);
  const answer = await settle(asked);
  expect(answer.picture).toBeUndefined();
});

it("ends a question when the same viewer asks another", async () => {
  const { session, work } = start();
  await work("t", "1");
  const { version, seen } = await settle(session.look(ask()));
  const old = session.look(ask({ version, seen }));
  await pass(100);
  expect(await settle(session.glance())).toMatchObject({ isWatched: true });
  void session.look(ask({ left: "hidden" }));
  await pass(20);
  await old;
  expect(await settle(session.glance())).toMatchObject({ isWatched: false });
});

it("says what there is to see without taking a picture", async () => {
  const { tabs, session, work } = start();
  expect(await settle(session.glance())).toEqual({ card: 0, isOver: true, isWatched: false });
  await work("one", "1", "One");
  await work("two", "1", "Two");
  await pass(300);
  const view = { id: "two", title: "Two", kind: "tab", place: 2, count: 2 };
  expect(await settle(session.glance())).toMatchObject({ card: 1, isOver: false, view });
  tabs.set("two", "held");
  await pass(300);
  expect((await settle(session.glance())).view).toBeUndefined();
  expect(tabs.looks).toBe(0);
  await pass(91_000);
  expect(await settle(session.glance())).toEqual({ card: 1, isOver: true, isWatched: false });
});

it("leaves the card as it is for a moment when the last tab is closed, then the work is over", async () => {
  const { tabs, session, work } = start();
  await work("t", "1", "Tab");
  await settle(session.look(ask()));
  // However long a call goes on.
  const { end } = session.begin("1", true);
  tabs.close("t");
  await pass(300);
  const idle = await settle(session.look(ask()));
  expect(idle).toMatchObject({ state: "idle", view: "t", views: [{ title: "Tab" }] });
  expect(idle.picture).toBeUndefined();
  await pass(9000);
  const done = await settle(session.look(ask()));
  expect(done).toMatchObject({ state: "done", views: [{ title: "Tab" }] });
  expect(done.final).toBeUndefined();
  end();
  // The same reply goes on.
  await work("u", "1");
  expect(await settle(session.look(ask()))).toMatchObject({ state: "live", view: "u" });
});

it("goes on with the tab that was on the screen when several are closed at once", async () => {
  const { tabs, session, work } = start();
  await work("t", "1", "Tab");
  await work("u", "1", "Other");
  await settle(session.look(ask()));
  tabs.close("u");
  tabs.close("t");
  await pass(300);
  const idle = await settle(session.look(ask({ has: ["u"] })));
  expect(idle).toMatchObject({ state: "idle", view: "u", views: [{ title: "Other" }] });
  expect(idle.closed).toContain("u");
});

it("keeps nothing of a tab that is not Vixi's any more, but still there", async () => {
  const { tabs, session, work } = start();
  await work("t", "1", "Tab");
  const { version, seen } = await settle(session.look(ask()));
  const next = settle(session.look(ask({ version, seen, has: ["t"] })));
  const before = Date.now();
  // As when the user takes over during the first call in a tab of theirs.
  tabs.drop("t");
  const answer = await next;
  expect(Date.now() - before).toBeLessThan(400);
  expect(answer).toMatchObject({ state: "done", views: [{ title: "Tab" }] });
  expect(answer.closed).toBeUndefined();
});

it("does not wait for the next picture when the one there is has to go", async () => {
  for (const isClosed of [false, true]) {
    const { tabs, session, work } = start();
    await work("b", "1");
    await work("a", "1");
    const { version, seen } = await settle(session.look(ask()));
    const look = tabs.look.bind(tabs);
    tabs.look = async (id, wish) => {
      // The next picture takes long.
      if (id === "b") await new Promise((resolve) => setTimeout(resolve, 1200));
      return look(id, wish);
    };
    const before = Date.now();
    if (isClosed) tabs.close("a");
    else tabs.set("a", "private");
    await work("b", "1");
    const answer = await settle(session.look(ask({ version, seen, has: ["a"] })));
    expect(answer).toMatchObject({ state: "live", view: "b" });
    const waited = Date.now() - before;
    if (isClosed) expect([waited > 900, answer.picture?.data]).toEqual([true, "b"]);
    else expect([waited < 500, answer.picture]).toEqual([true, undefined]);
  }
});

it("gives nobody a picture of a tab that somebody else has now, nor of one that is hidden in the same moment", async () => {
  const { tabs, session, work } = start();
  for (const id of ["c", "b", "a"]) await work(id, "1");
  for (const view of ["b", "a"])
    expect((await settle(session.look(ask({ view })))).picture?.data).toBe(view);
  tabs.looks = 0;
  tabs.drop("a");
  tabs.set("b", "held");
  await pass(260);
  for (const viewer of ["a", "b"]) {
    const answer = await settle(session.look(ask({ viewer, view: "a", has: ["a", "b"], ms: 100 })));
    expect(answer).toMatchObject({ state: "held", view: "b", closed: [] });
    expect(answer.picture).toBeUndefined();
  }
  // Nobody has looked at what is in it now.
  expect(tabs.looks).toBe(0);
});

it("goes on hiding a tab that nobody has looked at since a look found that the user has it", async () => {
  const { tabs, session, work } = start();
  await work("t", "1");
  await settle(session.look(ask()));
  const { look } = tabs;
  tabs.look = async () => ({ state: "held" });
  tabs.pictures.set("t", "other");
  await pass(1200);
  expect((await settle(session.look(ask()))).state).toBe("held");
  await pass(5000);
  expect(session.mayKeep("t")).toBe(false);
  // Only a look can say otherwise, also when there is no card and only the floating window asks. It takes none before the
  // agent has been there again.
  tabs.look = look;
  const { looks } = tabs;
  for (const isBack of [false, true]) {
    if (isBack) await work("t", "1");
    await pass(300);
    await settle(session.glance());
    await pass(300);
    expect((await settle(session.glance())).view?.id).toBe(isBack ? "t" : undefined);
    expect(tabs.looks).toBe(looks + (isBack ? 1 : 0));
  }
});

it("waits for the first picture also when there is no telling for a moment, after something private", async () => {
  const { tabs, session, work } = start();
  await work("t", "1");
  const { look } = tabs;
  tabs.look = async () => ({ state: "private" });
  expect(await settle(session.claim())).toBeUndefined();
  const { end } = session.begin("1", true);
  tabs.use("t");
  tabs.look = async () => ({ state: "busy" });
  setTimeout(() => (tabs.look = look), 370);
  const claimed = settle(session.claim());
  end();
  expect(await claimed).toMatchObject({ card: 1 });
});

it("keeps nothing for anybody of a tab that was closed after one of them saw that the user has it", async () => {
  const { tabs, session, work } = start();
  await work("b", "1");
  await work("a", "1");
  await settle(session.look(ask()));
  const look = tabs.look.bind(tabs);
  tabs.look = async (id, wish) => (id === "a" ? { state: "held" } : look(id, wish));
  await settle(session.look(ask({ viewer: "b" })));
  await pass(1200);
  expect((await settle(session.look(ask({ viewer: "b" })))).state).toBe("held");
  // The pictures say no more, and then it is closed.
  tabs.look = async (id, wish) =>
    id !== "a" ? look(id, wish) : { state: tabs.pictures.has("a") ? "busy" : "gone" };
  await pass(300);
  const late = await settle(session.look(ask({ has: ["a"] })));
  expect(late).toMatchObject({ state: "held", views: [{ id: "b" }, { id: "a", hidden: "held" }] });
  expect(session.mayKeep("a")).toBe(false);
  tabs.close("a");
  await pass(300);
  const after = await settle(session.look(ask({ has: ["a"] })));
  expect(after).toMatchObject({ state: "live", view: "b", closed: [] });
  tabs.close("b");
  await pass(300);
  const idle = await settle(session.look(ask({ has: ["a", "b"] })));
  expect(idle).toMatchObject({ state: "idle", view: "b", closed: ["b"] });
  expect([session.mayKeep("a"), session.mayKeep("b")]).toEqual([false, true]);
});

it("keeps nothing of a tab that was closed while the user had it", async () => {
  const { tabs, session, work } = start();
  await work("t", "1");
  await settle(session.look(ask()));
  tabs.set("t", "held");
  await pass(300);
  await settle(session.look(ask()));
  tabs.close("t");
  await pass(300);
  expect((await settle(session.look(ask()))).state).toBe("done");
});

it("hides a tab everywhere as soon as its pictures or the list say so", async () => {
  const { tabs, session, work } = start();
  await work("a", "1");
  await work("t", "1");
  await settle(session.look(ask()));
  tabs.look = async () => ({ state: "held" });
  tabs.pictures.set("t", "other");
  await pass(1200);
  const views = [{ id: "a" }, { id: "t", hidden: "held" }];
  expect(await settle(session.look(ask()))).toMatchObject({ state: "held", views });
});

it("a first call that takes long does not end the work", async () => {
  const { tabs, session } = start();
  const { end } = session.begin("1", true);
  void session.look(ask());
  await pass(12_000);
  end();
  tabs.use("t");
  expect((await settle(session.look(ask()))).state).toBe("live");
});

// ------------------------------------------------------------------------------------------ the picture that stays

/** What a card that has just been opened shows. */
const back = (session: PreviewSession, card = 1, more: Partial<Ask> = {}) =>
  settle(session.look(ask({ viewer: "back", card, last: true, ...more })));

it("leaves the last picture when the work is over, a small one, also if nobody was looking", async () => {
  const { tabs, session, work } = start();
  await work("t", "1", "Tab");
  await pass(3000);
  // The page has finished only now.
  tabs.pictures.set("t", "result");
  await pass(3000);
  expect(tabs.px).toBe(1200);
  tabs.pictures.set("t", "the user's own");
  await pass(85_000);
  // Vixi lets go of it, as it does by itself.
  tabs.drop("t");
  const done = await back(session);
  const views = [{ id: "t", kind: "tab", title: "Tab" }];
  expect(done).toMatchObject({ state: "done", view: "t", views, picture: jpeg("result") });
  // It is sent once to whoever has it, and as often as somebody comes back.
  const { version, seen } = done;
  const from = Date.now();
  expect((await back(session, 1, { version, seen })).picture).toBeUndefined();
  expect(Date.now() - from).toBeGreaterThanOrEqual(5000);
  await pass(3_600_000);
  expect((await back(session)).picture).toEqual(jpeg("result"));
});

it("leaves the last picture when the next reply has its own card", async () => {
  const { tabs, session, work } = start();
  await work("t", "1");
  await pass(1600);
  const { version, seen } = await settle(session.look(ask({ last: true })));
  const waiting = session.look(ask({ last: true, version, seen }));
  await work("t", "2");
  tabs.pictures.set("t", "next");
  const left = { state: "done", final: true, view: "t", picture: jpeg("t") };
  expect(await settle(waiting)).toMatchObject(left);
  await pass(2000);
  tabs.set("t", "held");
  await pass(1000);
  // What becomes of the tab later is no matter of this card's.
  expect(await back(session)).toMatchObject(left);
  // One from before does not know what to do with it, and would ask for it for ever.
  const old = await settle(session.look(ask()));
  expect(old).toMatchObject({ state: "done", final: true, views: [{ id: "t" }] });
  expect([old.view, old.seen, old.picture]).toEqual([undefined, undefined, undefined]);
});

it("leaves the picture of the tab that was shown last, also when the agent has closed it", async () => {
  const { tabs, session, work } = start();
  for (const id of ["a", "b"]) await work(id, "1");
  await pass(1600);
  await settle(session.look(ask({ view: "a" })));
  await pass(1000);
  await work("b", "2");
  expect(await back(session)).toMatchObject({ view: "a", views: [{ id: "a" }, { id: "b" }] });
  await pass(1600);
  tabs.close("b");
  await pass(9000);
  expect(await back(session, 2)).toMatchObject({ state: "done", view: "b", picture: jpeg("b") });
});

it.each(["held", "private", "somebody else's", "private, as only a look finds"])(
  "leaves nothing of a tab that is %s by then",
  async (what) => {
    for (const isNext of [false, true]) {
      const { tabs, session, work } = start();
      await work("a", "1");
      await pass(1600);
      await work("t", "1");
      await pass(6000);
      if (what === "held" || what === "private") tabs.set("t", what);
      else if (what === "somebody else's") tabs.list = [];
      else {
        tabs.look = async () => ({ state: "private" });
        void session.look(ask());
      }
      await pass(600);
      if (isNext) await work("b", "2");
      else await pass(90_000);
      const done = await back(session);
      expect(done).toMatchObject({ state: "done", views: [{ id: "a" }, { id: "t" }] });
      expect([done.view, done.picture]).toEqual([undefined, undefined]);
    }
  },
);

it("takes no picture to stay of what the user took while it was being made", async () => {
  const { tabs, session, work } = start();
  await work("t", "1");
  let open = () => {};
  tabs.gate = new Promise((resolve) => (open = resolve));
  await pass(1600);
  tabs.set("t", "held");
  await pass(600);
  open();
  await pass(90_000);
  expect((await back(session)).picture).toBeUndefined();
});

it("keeps the picture until there is another when the same reply goes on after all", async () => {
  const { tabs, session, work } = start();
  await work("t", "1");
  await pass(95_000);
  tabs.drop("t");
  const { seen, version } = await back(session);
  const { end } = session.begin("1", true);
  await pass(600);
  expect(await back(session, 1, { seen, version, has: ["t"], ms: 300 })).toMatchObject({
    view: "t",
  });
  tabs.use("u");
  end();
  const live = await back(session, 1, { seen, version, has: ["t"] });
  expect(live).toMatchObject({ state: "live", view: "u", closed: ["t"], picture: jpeg("u") });
});

it("remembers the last pictures of twenty cards, and the names of more", async () => {
  const { session, work } = start();
  for (let turn = 1; turn <= 22; turn++) {
    await work("t", String(turn));
    await pass(1600);
  }
  expect((await back(session, 2)).picture).toBeDefined();
  const first = await back(session, 1);
  expect(first).toMatchObject({ state: "done", views: [{ id: "t" }] });
  expect(first.picture).toBeUndefined();
});

it("asks again until there is a picture to stay", async () => {
  const { tabs, session, work } = start();
  await work("t", "1");
  const look = vi.spyOn(tabs, "look").mockResolvedValue({ state: "busy" });
  await pass(12_000);
  expect(look.mock.calls.length).toBeLessThan(10);
  look.mockRestore();
  await pass(2600);
  const { looks } = tabs;
  await pass(20_000);
  expect(tabs.looks).toBe(looks);
  await work("t", "2");
  expect((await back(session)).picture).toEqual(jpeg("t"));
});

it("leaves the picture with the card that has it when the next reply comes sooner than one to keep", async () => {
  for (const isHeld of [false, true]) {
    const { tabs, session, work } = start();
    await work("t", "1");
    await settle(session.look(ask({ last: true })));
    if (isHeld) tabs.set("t", "held");
    await pass(600);
    await work("u", "2");
    const done = await settle(session.look(ask({ last: true, has: ["t"] })));
    expect(done).toMatchObject({ state: "done", final: true });
    expect([done.view, done.picture]).toEqual([isHeld ? undefined : "t", undefined]);
    // Nor is there one for who comes back.
    expect((await back(session)).view).toBeUndefined();
  }
});

it("does not disturb whoever looks when it takes the picture that stays", async () => {
  const { session, work } = start();
  await work("t", "1");
  let last = await settle(session.look(ask()));
  for (let i = 0; i < 3; i++) {
    last = await settle(session.look(ask({ version: last.version, seen: last.seen })));
    expect(last).toMatchObject({ state: "live", seen: "t.t" });
    expect(last.picture).toBeUndefined();
  }
});

// ------------------------------------------------------------------------------------------ the MCP App around it

const app = (perCall: boolean) => {
  const tabs = new Tabs();
  const made = createPreviewApp({ name: "test", sources: [tabs], perCall });
  made.initialize({ capabilities: { extensions: { "io.modelcontextprotocol/ui": {} } } });
  const run = async () => (tabs.use("t", "</script><b>"), { content: [] });
  const read = async (uri: string) =>
    ((await settle(made.read(uri))).contents as { text: string }[])[0]?.text;
  return { made, run, read };
};

it("per call: the document of the first call of a turn is the card, and the others have none", async () => {
  const { made, run, read } = app(true);
  const { uri } = made;
  const work = (name: string, turn: string) =>
    settle(made.work(name, { "x-codex-turn-metadata": JSON.stringify({ turn_id: turn }) }, run));
  await work("chrome_status", "1");
  expect(await read(uri)).toBeUndefined();
  await work("chrome_act", "1");
  const page = await read(uri);
  expect(page).toContain('"card":1');
  expect(page).not.toContain("</script><b>");
  await work("chrome_open", "1");
  expect(await read(uri)).toBeUndefined();
  await work("chrome_open", "2");
  expect(await read(uri)).toContain('"card":2');
  expect(made.describe({ name: "chrome_act" })).toHaveProperty("_meta");
  expect(made.describe({ name: "chrome_tabs" })).not.toHaveProperty("_meta");
});

it("elsewhere: one document for all, and the result says which card it is", async () => {
  const { made, run, read } = app(false);
  const { uri } = made;
  const first = await settle(made.work("chrome_open", undefined, run));
  expect(first).toMatchObject({ _meta: { "vixi/card": 1 } });
  expect(await settle(made.work("chrome_open", undefined, run))).toMatchObject({
    _meta: { "vixi/card": 0 },
  });
  expect(await settle(made.work("chrome_act", undefined, run))).not.toHaveProperty("_meta");
  const page = (await read(uri))!;
  const { base } = JSON.parse(/const boot = (\{.*?\});/.exec(page)![1]!);
  expect(JSON.parse((await read(`${base}?viewer=a&card=1`))!)).toMatchObject({
    state: "live",
    view: "t",
  });
  // A card that shows a hundred tabs names them all.
  const has = Array.from({ length: 100 }, () => crypto.randomUUID());
  expect(JSON.parse((await read(`${base}?viewer=a&card=1&has=${has}`))!)).toMatchObject({
    view: "t",
  });
  const [tool] = made.tools as { name: string }[];
  const answer = await settle(made.callTool(tool!.name, { uri: `${base}?viewer=a&card=1` }));
  expect(JSON.parse((answer as { _meta: { look: string } })._meta.look).state).toBe("live");
  expect(await settle(made.callTool(tool!.name, { uri: "file:///etc/passwd" }))).toMatchObject({
    isError: true,
  });
});

it("elsewhere: a call that ends late does not get the card of the next reply", async () => {
  const { made, run } = app(false);
  let finish = () => {};
  const isFinished = new Promise<void>((resolve) => (finish = resolve));
  const call = (turn_id: string, ready?: Promise<void>) =>
    made.work("chrome_open", { "x-codex-turn-metadata": { turn_id } }, async () => {
      await ready;
      return run();
    });
  const late = call("1", isFinished);
  await pass(50);
  expect(await settle(call("2"))).toMatchObject({ _meta: { "vixi/card": 2 } });
  finish();
  expect(await settle(late)).toMatchObject({ _meta: { "vixi/card": 0 } });
});

it("a card of an earlier connection is over, and nothing else can be read", async () => {
  const { made, read } = app(true);
  const old = `ui://vixi-preview/${"0".repeat(8)}-0000-0000-0000-${"0".repeat(12)}/look?card=1`;
  expect(JSON.parse((await read(old))!)).toMatchObject({ state: "done", final: true });
  await expect(made.read("file:///etc/passwd")).rejects.toThrow("Unknown resource");
});

it("says soon that there is no card when a call has used nothing that can be seen", async () => {
  const { tabs, session, work } = start();
  const { end } = session.begin("1", true);
  end();
  const at = Date.now();
  expect(await settle(session.claim())).toBeUndefined();
  expect(Date.now() - at).toBeLessThan(700);
  // The next call has it, also when the list is a little late.
  session.begin("1", true).end();
  const claimed = session.claim();
  await pass(300);
  tabs.use("t");
  expect(await settle(claimed)).toMatchObject({ card: 1, views: [{ id: "t" }] });
  await work("t", "2");
  // One that does not answer may have something.
  tabs.list = [];
  tabs.isSilent = true;
  session.begin("3", true).end();
  const later = Date.now();
  expect(await settle(session.claim())).toBeUndefined();
  expect(Date.now() - later).toBeGreaterThanOrEqual(1500);
});

it("asks for no lists once the work is over, until it goes on", async () => {
  const { tabs, session, work } = start();
  const views = vi.spyOn(tabs, "views");
  await work("t");
  await pass(91_000);
  const over = await settle(session.look(ask()));
  expect(over.state).toBe("done");
  views.mockClear();
  const waiting = session.look(ask({ version: over.version }));
  await pass(4000);
  expect(views.mock.calls.length).toBeLessThan(2);
  await work("t");
  // It has another card now.
  expect((await settle(waiting)).final).toBe(true);
});

it("takes a client that never asks for the document for one without a card", async () => {
  for (const isChat of [true, false]) {
    const { made, run, read } = app(true);
    expect(made.hasCard).toBe(true);
    await settle(made.work("chrome_open", undefined, run));
    expect(made.hasCard).toBe(true);
    if (isChat) await read(made.uri);
    await pass(6000);
    expect(made.hasCard).toBe(isChat);
  }
});
