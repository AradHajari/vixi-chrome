// Which tabs each MCP connection works in, for its preview. Lives in the process that has the browser, where a call's tab
// is known. A tab belongs to the connection that used it last, and only that one may look at it.
import { randomUUID } from "node:crypto";
import type { Listing, Look, View, Wish } from "../preview/session.ts";
import { type Bridge, isRecord, type Tab, type Work } from "./bridge";

/** When a call went to a tab, and its place among all of them. */
interface Entry {
  readonly number: number;
  readonly at: number;
}

interface Visit {
  readonly id: string;
  readonly session: string;
  readonly device: string;
  readonly tab: number;
  /** The browser's, from its start to its end: the next one gives the number to another tab. */
  readonly run: string;
  /** The last one of a call that has gone through there. None: the first call is still under way. */
  last?: Entry;
  /**
   * The last ones of all calls under way there, other connections' too. If its own all fail and none has gone through, it was
   * never there.
   */
  readonly now: Map<Call, Entry>;
  /** It was to be seen, or the user had it, when the browser was last there. */
  isThere: boolean;
  /** What it was called when that could last be seen. */
  title: string;
  /** Who had it when Vixi was last using it. It lets go of a tab just before that is closed. */
  work?: Work;
}

/** Tabs remembered over all connections. */
const MOST = 256;
const NOWHERE: Entry = { number: 0, at: 0 };
/** Chrome stops and starts the extension as it likes. One that has gone this long is not about to connect again. */
const AWAY_MS = 20_000;

/** One call, from its start, and where each step of it went. One that is no batch is a single step. */
export interface Call extends Entry {
  readonly session: string;
  readonly steps: Map<number, Entry & { readonly key: string }>;
}

/** A step that has gone through. */
export interface Step {
  readonly tab: number;
  readonly step: number;
}

const keyOf = (device: string, tab: number) => `${device}/${tab}`;
const isOwn = ({ session }: Visit, call: Call) => call.session === session;
/** Another connection's call is under way there: what is to be seen now may be its work. */
const isShared = (visit: Visit) => [...visit.now.keys()].some((call) => !isOwn(visit, call));
/** The tab that a call went to last is where the agent is. */
const latestOf = (visit: Visit): Entry =>
  [...visit.now]
    .flatMap(([call, entry]) => (isOwn(visit, call) ? [entry] : []))
    .reduce((a, b) => (b.number > a.number ? b : a), visit.last ?? NOWHERE);

export class Views {
  private readonly visits = new Map<string, Visit>();
  private readonly awaySince = new Map<string, number>();
  private count = 0;

  constructor(private readonly bridge: Bridge) {
    // Not only when somebody asks: a tab may be taken over and closed between two questions.
    bridge.onTabs = (device) => {
      for (const visit of this.visits.values()) if (visit.device === device) this.hear(visit);
    };
  }

  /** A call that starts now. */
  call(session: string): Call {
    return { ...this.next(), session, steps: new Map() };
  }

  /**
   * A step of a call starts in a tab. If nobody has it, it can be seen from now on, should the browser let the call work
   * there.
   */
  start(device: string, tab: number, call: Call, step = 0): void {
    const entry = this.next();
    call.steps.set(step, { ...entry, key: keyOf(device, tab) });
    const visit = this.at(device, tab) ?? this.open(call.session, device, tab);
    visit?.now.set(call, entry);
  }

  /**
   * The call may work in these tabs. Whoever has one is told nothing of it until the call is over, as not every extension
   * says when a step gets there: 1.5.0 does not.
   */
  expect(device: string, tabs: readonly number[], call: Call): void {
    for (const tab of tabs) {
      const visit = this.at(device, tab);
      if (visit && !isOwn(visit, call)) visit.now.set(call, NOWHERE);
    }
  }

  /**
   * These steps of the call have gone through. Only that makes a tab its connection's own: another's too, unless that one
   * has been there later.
   */
  did(device: string, steps: readonly Step[], call: Call): void {
    // A tab that the call has opened counts from its start, and a step that nobody has told of from the one before.
    let entry: Entry = call;
    for (const { tab, step } of steps) {
      const told = call.steps.get(step);
      if (told?.key === keyOf(device, tab)) entry = told;
      let visit = this.at(device, tab);
      if (visit?.session !== call.session) {
        if (visit?.last && entry.number < visit.last.number) continue;
        visit = this.open(call.session, device, tab, visit?.now);
      }
      if (!visit) continue;
      visit.now.delete(call);
      if (entry.number >= (visit.last?.number ?? 0)) {
        visit.last = entry;
        // Of two that count from the same moment, the last one is last.
        this.keep(visit);
      }
    }
  }

  /** The call is over, whatever has become of it and of the browser. `isLost`: nobody knows what it has done. */
  end(call: Call, isLost = false): void {
    for (const [key, visit] of [...this.visits]) {
      const { device, tab, now, last } = visit;
      if (!now.delete(call)) continue;
      // What is in another connection's tab now may be this one's work.
      const isMixed = isLost && !isOwn(visit, call);
      if (!isMixed && (last || latestOf(visit).number)) continue;
      this.visits.delete(key);
      // It was never there. Whoever else is has the tab now.
      const [next] = now.keys();
      if (next) this.open(next.session, device, tab, now);
    }
  }

  private next(): Entry {
    return { number: ++this.count, at: Date.now() };
  }

  private at(device: string, tab: number): Visit | undefined {
    const visit = this.visits.get(keyOf(device, tab));
    return visit?.run === this.bridge.run(device) ? visit : undefined;
  }

  private open(
    session: string,
    device: string,
    tab: number,
    now: Visit["now"] = new Map(),
  ): Visit | undefined {
    const run = this.bridge.canLook(device) ? this.bridge.run(device) : undefined;
    if (!run) return undefined;
    const id = randomUUID();
    const visit: Visit = { id, session, device, tab, run, now, isThere: false, title: "" };
    this.keep(visit);
    return visit;
  }

  private keep(visit: Visit): void {
    const key = keyOf(visit.device, visit.tab);
    this.visits.delete(key);
    this.visits.set(key, visit);
    if (this.visits.size > MOST) this.visits.delete(this.visits.keys().next().value!);
  }

  /** The tab, if the browser is in the run it is from, and has it. */
  private tabOf({ device, tab, run }: Visit): Tab | undefined {
    return this.bridge.run(device) === run ? this.bridge.tab(device, tab) : undefined;
  }

  /** Notes what the browser, which is there, has said of the tab. */
  private hear(visit: Visit): Tab | undefined {
    const tab = this.tabOf(visit);
    if (tab?.work) visit.work = tab.work;
    // The browser may be about to refuse the first call: then the tab was never this connection's.
    visit.isThere = tab?.work === "on" || (!!tab?.work && !!visit.last);
    // While somebody else has the tab, where they go in it is theirs.
    if (tab?.work === "on" && !isShared(visit))
      visit.title = tab.title.trim().slice(0, 200) || hostOf(tab.url);
    return tab;
  }

  list(session: string): Listing {
    const views: View[] = [];
    const closed: string[] = [];
    const mine = [...this.visits.values()]
      .filter((visit) => visit.session === session)
      .sort((a, b) => latestOf(a).number - latestOf(b).number);
    for (const visit of mine) {
      if (!this.bridge.run(visit.device)) {
        const since = this.awaySince.get(visit.device) ?? Date.now();
        this.awaySince.set(visit.device, since);
        if (visit.isThere && Date.now() - since < AWAY_MS) views.push(viewOf(visit));
        continue;
      }
      this.awaySince.delete(visit.device);
      const tab = this.hear(visit);
      // Of one that the user had, or that was private, no picture may stay, though it has been closed.
      if (!tab && visit.work === "on") closed.push(visit.id);
      if (!visit.isThere) continue;
      views.push({ ...viewOf(visit), ...(tab?.bounds ? { bounds: tab.bounds } : {}) });
    }
    return { views, closed };
  }

  private find(session: string, id: string): Visit | undefined {
    const visit = [...this.visits.values()].find((v) => v.id === id && v.session === session);
    return visit && this.bridge.run(visit.device) === visit.run ? visit : undefined;
  }

  async look(
    session: string,
    id: string,
    { seen, ms, px }: Wish,
    signal?: AbortSignal,
  ): Promise<Look> {
    const visit = this.find(session, id);
    if (!visit) return { state: "busy" };
    // Of one that the user had first, the list says that there is nothing to keep.
    const gone = (): Look => ({ state: visit.work === "on" ? "gone" : "busy" });
    // The browser says so sooner than it answers.
    if (!this.tabOf(visit)) return gone();
    if (isShared(visit)) return { state: "busy" };
    const args = { tab: visit.tab, ms, px, ...seen };
    const out = await this.bridge.invoke(
      visit.device,
      "browser.look",
      args,
      ms + 1000,
      signal,
      undefined,
      session,
    );
    if (this.find(session, id) !== visit) {
      const run = this.bridge.run(visit.device);
      // With the browser its tabs have been closed. Otherwise another connection has it, or the extension has gone to sleep.
      return run && run !== visit.run ? gone() : { state: "busy" };
    }
    const r = out.ok && isRecord(out.result) ? out.result : {};
    if (r.state === "live" && isShared(visit)) return { state: "busy" };
    // The extension of 1.5.0 calls one gone that it has only let go of.
    if (r.state === "gone" && r.isClosed === true) return gone();
    if (r.state !== "live" || typeof r.hash !== "string")
      return { state: r.state === "held" || r.state === "private" ? r.state : "busy" };
    const mime = r.mime === "image/png" ? "image/png" : "image/jpeg";
    const width = typeof r.width === "number" ? { width: r.width } : {};
    return {
      state: "live",
      hash: r.hash,
      sharp: r.sharp === true,
      ...(typeof r.doing === "string" ? { doing: r.doing.slice(0, 200) } : {}),
      ...(typeof r.data === "string" ? { picture: { mime, data: r.data, ...width } } : {}),
    };
  }

  async show(session: string, id: string): Promise<void> {
    const visit = this.find(session, id);
    if (visit) await this.bridge.invoke(visit.device, "browser.show", { tab: visit.tab }, 5000);
  }
}

const viewOf = (visit: Visit): View => {
  const { id, title, work = "on" } = visit;
  return { id, kind: "tab", title, at: latestOf(visit).at, state: work === "on" ? "live" : work };
};

function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}
