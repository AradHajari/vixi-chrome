// Which tabs each MCP connection works in, for its preview. Lives in the process that has the browser, where a call's tab
// is known. A tab belongs to the connection that used it last, and only that one may look at it.
import { randomUUID } from "node:crypto";
import type { Look, View, Wish } from "../preview/session.ts";
import { type Bridge, isRecord } from "./bridge";

interface Visit {
  readonly id: string;
  readonly session: string;
  readonly device: string;
  readonly tab: number;
  /** The browser's, from its start to its end: the next one gives the number to another tab. */
  readonly run: string;
  /** The last call that has gone through there. None: the first one is still under way. */
  call: number;
  at: number;
  /** Those under way there, by number, and since when. If all fail and none has gone through, it was never there. */
  readonly now: Map<number, number>;
  /** What it was called, and its state, when they could last be seen. */
  title: string;
  state: View["state"];
}

/** Tabs remembered over all connections. */
const MOST = 256;
/** Chrome stops and starts the extension as it likes. One that has gone this long is not about to connect again. */
const AWAY_MS = 20_000;
const STATES = new Set(["held", "private", "gone", "busy"]);

/** One call: calls are counted as they start. */
export interface Call {
  readonly number: number;
  readonly at: number;
}

export class Views {
  private readonly visits = new Map<string, Visit>();
  private readonly awaySince = new Map<string, number>();
  private calls = 0;

  constructor(private readonly bridge: Bridge) {}

  /** A call that starts now. */
  call(): Call {
    return { number: ++this.calls, at: Date.now() };
  }

  /**
   * A call starts in a tab, or goes on to it. If nobody has it, it can be seen from now on, should the browser let the call
   * work there.
   */
  start(session: string, device: string, tab: number, { number }: Call): void {
    const visit = this.at(device, tab) ?? this.open(session, device, tab);
    if (visit?.session !== session) return;
    visit.now.set(number, Date.now());
    this.keep(visit);
  }

  /**
   * What the call has done in `tabs` has gone through, in the last one last. Only that makes a tab its connection's own:
   * another's too, unless a later call of that one has gone through there.
   */
  did(session: string, device: string, tabs: readonly number[], call: Call): void {
    const lastFirst = [...new Set([...tabs].reverse())];
    // It may have gone back to one and failed there: then that is not where it was last.
    let latest = Infinity;
    const used = lastFirst.map((tab) => {
      latest = Math.min(latest, this.at(device, tab)?.now.get(call.number) ?? call.at);
      return { tab, at: latest };
    });
    for (const { tab, at } of used.reverse()) {
      let visit = this.at(device, tab);
      if (visit?.session !== session) {
        if (visit && call.number < visit.call) continue;
        visit = this.open(session, device, tab);
      }
      if (!visit) continue;
      visit.now.delete(call.number);
      visit.call = Math.max(visit.call, call.number);
      visit.at = Math.max(visit.at, at);
      this.keep(visit);
    }
  }

  /** The call is over, whatever has become of it and of the browser. */
  end({ number }: Call): void {
    for (const [key, { now, call }] of this.visits)
      if (now.delete(number) && !now.size && !call) this.visits.delete(key);
  }

  private at(device: string, tab: number): Visit | undefined {
    const visit = this.visits.get(`${device}/${tab}`);
    return visit?.run === this.bridge.run(device) ? visit : undefined;
  }

  private open(session: string, device: string, tab: number): Visit | undefined {
    const run = this.bridge.canLook(device) ? this.bridge.run(device) : undefined;
    return run
      ? {
          ...{ id: randomUUID(), session, device, tab, run },
          ...{ call: 0, at: 0, now: new Map(), title: "", state: "live" },
        }
      : undefined;
  }

  /** As the one used last. */
  private keep(visit: Visit): void {
    const key = `${visit.device}/${visit.tab}`;
    this.visits.delete(key);
    this.visits.set(key, visit);
    if (this.visits.size > MOST) this.visits.delete(this.visits.keys().next().value!);
  }

  list(session: string): View[] {
    const mine = [...this.visits.values()].filter((visit) => visit.session === session);
    const devices = this.bridge.devices();
    return mine.flatMap((visit): View[] => {
      const run = this.bridge.run(visit.device);
      if (!run) {
        const since = this.awaySince.get(visit.device) ?? Date.now();
        this.awaySince.set(visit.device, since);
        return Date.now() - since < AWAY_MS ? [viewOf(visit)] : [];
      }
      this.awaySince.delete(visit.device);
      const device = devices.find((d) => d.deviceId === visit.device);
      const tab = device?.tabs.find((t) => t.tabId === visit.tab);
      if (!tab?.work || run !== visit.run) return [];
      // The browser may be about to refuse the first call: then the tab was never this connection's.
      if (!visit.call && tab.work !== "on") return [];
      visit.state = tab.work === "on" ? "live" : tab.work;
      // While the user has the tab, where they go in it is theirs.
      if (tab.work === "on") visit.title = tab.title.trim().slice(0, 200) || hostOf(tab.url);
      return [{ ...viewOf(visit), ...(tab.bounds ? { bounds: tab.bounds } : {}) }];
    });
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
    const args = { tab: visit.tab, ms, px, ...seen };
    const out = await this.bridge.invoke(visit.device, "browser.look", args, ms + 1000, signal);
    if (this.find(session, id) !== visit) {
      const run = this.bridge.run(visit.device);
      // With the browser its tabs have been closed. Otherwise another connection has it, or the extension has gone to sleep.
      return { state: run && run !== visit.run ? "gone" : "busy" };
    }
    const r = out.ok && isRecord(out.result) ? out.result : {};
    if (r.state !== "live" || typeof r.hash !== "string")
      return { state: STATES.has(r.state as string) ? (r.state as "busy") : "busy" };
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

const viewOf = ({ id, title, at, now, state }: Visit): View => ({
  id,
  kind: "tab",
  title,
  at: Math.max(at, ...now.values()),
  state,
});

function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}
