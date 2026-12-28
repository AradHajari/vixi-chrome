// Which tabs each MCP connection works in, for its preview. Lives in the process that has the browser, where a call's tab
// is known. A tab belongs to the connection that used it last, and only that one may look at it.
import { randomUUID } from "node:crypto";
import type { Listing, Look, View, Wish } from "../preview/session.ts";
import { type Bridge, isRecord, type Tab } from "./bridge";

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
  /** The last ones of the calls under way there. If all fail and none has gone through, it was never there. */
  readonly now: Map<Call, Entry>;
  /** It was in the list when the browser was last there. */
  isThere: boolean;
  /** What it was called, and its state, when they could last be seen. */
  title: string;
  state: View["state"];
}

/** Tabs remembered over all connections. */
const MOST = 256;
/** Chrome stops and starts the extension as it likes. One that has gone this long is not about to connect again. */
const AWAY_MS = 20_000;
const STATES = new Set(["held", "private", "gone", "busy"]);

/** One call, from its start, and where each step of it went. One that is no batch is a single step. */
export interface Call extends Entry {
  readonly steps: Map<number, Entry & { readonly key: string }>;
}

/** A step that has gone through. */
export interface Step {
  readonly tab: number;
  readonly step: number;
}

const keyOf = (device: string, tab: number) => `${device}/${tab}`;
/** The tab that a call went to last is where the agent is. */
const latestOf = ({ last, now }: Visit): Entry =>
  [...now.values()].reduce((a, b) => (b.number > a.number ? b : a), last ?? { number: 0, at: 0 });

export class Views {
  private readonly visits = new Map<string, Visit>();
  private readonly awaySince = new Map<string, number>();
  private count = 0;

  constructor(private readonly bridge: Bridge) {}

  /** A call that starts now. */
  call(): Call {
    return { ...this.next(), steps: new Map() };
  }

  /**
   * A step of a call starts in a tab. If nobody has it, it can be seen from now on, should the browser let the call work
   * there.
   */
  start(session: string, device: string, tab: number, call: Call, step?: number): void {
    const entry = this.next();
    if (step !== undefined) call.steps.set(step, { ...entry, key: keyOf(device, tab) });
    const visit = this.at(device, tab) ?? this.open(session, device, tab);
    if (visit?.session === session) visit.now.set(call, entry);
  }

  /**
   * These steps of the call have gone through. Only that makes a tab its connection's own: another's too, unless that one
   * has been there later.
   */
  did(session: string, device: string, steps: readonly Step[], call: Call): void {
    // A tab that the call has opened counts from its start, and a step that nobody has told of from the one before.
    let entry: Entry = call;
    for (const { tab, step } of steps) {
      const told = call.steps.get(step);
      if (told?.key === keyOf(device, tab)) entry = told;
      let visit = this.at(device, tab);
      if (visit?.session !== session) {
        if (visit?.last && entry.number < visit.last.number) continue;
        visit = this.open(session, device, tab);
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

  /** The call is over, whatever has become of it and of the browser. */
  end(call: Call): void {
    for (const [key, { now, last }] of this.visits)
      if (now.delete(call) && !now.size && !last) this.visits.delete(key);
  }

  private next(): Entry {
    return { number: ++this.count, at: Date.now() };
  }

  private at(device: string, tab: number): Visit | undefined {
    const visit = this.visits.get(keyOf(device, tab));
    return visit?.run === this.bridge.run(device) ? visit : undefined;
  }

  private open(session: string, device: string, tab: number): Visit | undefined {
    const run = this.bridge.canLook(device) ? this.bridge.run(device) : undefined;
    if (!run) return undefined;
    const visit: Visit = {
      ...{ id: randomUUID(), session, device, tab, run },
      ...{ now: new Map(), isThere: false, title: "", state: "live" },
    };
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
      const tab = this.tabOf(visit);
      if (!tab) closed.push(visit.id);
      // The browser may be about to refuse the first call: then the tab was never this connection's.
      visit.isThere = tab?.work === "on" || (!!tab?.work && !!visit.last);
      if (!tab?.work || !visit.isThere) continue;
      visit.state = tab.work === "on" ? "live" : tab.work;
      // While the user has the tab, where they go in it is theirs.
      if (tab.work === "on") visit.title = tab.title.trim().slice(0, 200) || hostOf(tab.url);
      views.push({ ...viewOf(visit), ...(tab.bounds ? { bounds: tab.bounds } : {}) });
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
    // The browser says so sooner than it answers.
    if (!this.tabOf(visit)) return { state: "gone" };
    const args = { tab: visit.tab, ms, px, ...seen };
    const out = await this.bridge.invoke(visit.device, "browser.look", args, ms + 1000, signal);
    if (this.find(session, id) !== visit) {
      const run = this.bridge.run(visit.device);
      // With the browser its tabs have been closed. Otherwise another connection has it, or the extension has gone to sleep.
      return { state: run && run !== visit.run ? "gone" : "busy" };
    }
    const r = out.ok && isRecord(out.result) ? out.result : {};
    if (r.state !== "live" || typeof r.hash !== "string") {
      // The extension of 1.5.0 calls one gone that it has only let go of.
      const isKnown = STATES.has(r.state as string) && (r.state !== "gone" || r.isClosed === true);
      return { state: isKnown ? (r.state as "busy") : "busy" };
    }
    const mime = r.mime === "image/png" ? "image/png" : "image/jpeg";
    const width = typeof r.width === "number" ? { width: r.width } : {};
    return {
      state: "live",
      hash: r.hash,
      sharp: r.sharp === true,
      ...(typeof r.data === "string" ? { picture: { mime, data: r.data, ...width } } : {}),
    };
  }

  async show(session: string, id: string): Promise<void> {
    const visit = this.find(session, id);
    if (visit) await this.bridge.invoke(visit.device, "browser.show", { tab: visit.tab }, 5000);
  }
}

const viewOf = (visit: Visit): View => {
  const { id, title, state } = visit;
  return { id, kind: "tab", title, at: latestOf(visit).at, state };
};

function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}
