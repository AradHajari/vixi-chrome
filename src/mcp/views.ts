// Which tabs each MCP connection works in, for its preview. Lives in the process that has the browser, where a call's tab
// is known. A tab belongs to the connection that used it last, and only that one may look at it.
import { randomUUID } from "node:crypto";
import type { Look, Seen, View } from "../preview/session.ts";
import { type Bridge, isRecord } from "./bridge";

interface Visit {
  readonly id: string;
  readonly session: string;
  readonly device: string;
  readonly tab: number;
  /** The browser's, from its start to its end: the next one gives the number to another tab. */
  readonly run: string;
  /** The call that used it last. */
  call: number;
  at: number;
  /** What it was called, and its state, when they could last be seen. */
  title: string;
  state: View["state"];
}

/** Tabs remembered over all connections. */
const MOST = 256;
/** Chrome stops and starts the extension as it likes. One that has gone this long is not about to connect again. */
const AWAY_MS = 20_000;
const STATES = new Set(["held", "private", "gone", "busy"]);

export class Views {
  private readonly visits = new Map<string, Visit>();
  private readonly awaySince = new Map<string, number>();
  private calls = 0;

  constructor(private readonly bridge: Bridge) {}

  /** The number of a call that starts now. */
  call(): number {
    return ++this.calls;
  }

  /**
   * A call starts in the tab, or has gone through there. Only then is another connection's tab its own, unless that one
   * started a later call there.
   */
  visit(session: string, device: string, tab: number, call: number, isDone: boolean): void {
    const run = this.bridge.run(device);
    if (!run) return;
    const key = `${device}/${tab}`;
    let visit = this.visits.get(key);
    if (visit?.session !== session || visit.run !== run) {
      if (visit?.run === run && (!isDone || call < visit.call)) return;
      const id = randomUUID();
      visit = { id, session, device, tab, run, call, at: 0, title: "", state: "live" };
    }
    visit.call = Math.max(visit.call, call);
    visit.at = Date.now();
    this.visits.delete(key);
    this.visits.set(key, visit);
    if (this.visits.size > MOST) this.visits.delete(this.visits.keys().next().value!);
  }

  list(session: string): View[] {
    const mine = [...this.visits.values()].filter((visit) => visit.session === session);
    const devices = this.bridge.devices();
    return mine
      .filter((visit) => {
        const run = this.bridge.run(visit.device);
        if (!run) {
          const since = this.awaySince.get(visit.device) ?? Date.now();
          this.awaySince.set(visit.device, since);
          return Date.now() - since < AWAY_MS;
        }
        this.awaySince.delete(visit.device);
        const device = devices.find((d) => d.deviceId === visit.device);
        const tab = device?.tabs.find((t) => t.tabId === visit.tab);
        if (!tab?.work || run !== visit.run) return false;
        visit.state = tab.work === "on" ? "live" : tab.work;
        // While the user has the tab, where they go in it is theirs.
        if (tab.work === "on") visit.title = tab.title.trim().slice(0, 200) || hostOf(tab.url);
        return true;
      })
      .map(({ id, title, at, state }) => ({ id, kind: "tab", title, at, state }));
  }

  private find(session: string, id: string): Visit | undefined {
    const visit = [...this.visits.values()].find((v) => v.id === id && v.session === session);
    return visit && this.bridge.run(visit.device) === visit.run ? visit : undefined;
  }

  async look(
    session: string,
    id: string,
    seen: Seen | undefined,
    ms: number,
    signal?: AbortSignal,
  ): Promise<Look> {
    const visit = this.find(session, id);
    if (!visit) return { state: "busy" };
    const args = { tab: visit.tab, ms, ...seen };
    const out = await this.bridge.invoke(visit.device, "browser.look", args, ms + 1000, signal);
    if (this.find(session, id) !== visit) return { state: "gone" };
    const r = out.ok && isRecord(out.result) ? out.result : {};
    if (r.state !== "live" || typeof r.hash !== "string")
      return { state: STATES.has(r.state as string) ? (r.state as "busy") : "busy" };
    const mime = r.mime === "image/png" ? "image/png" : "image/jpeg";
    return {
      state: "live",
      hash: r.hash,
      sharp: r.sharp === true,
      ...(typeof r.data === "string" ? { picture: { mime, data: r.data } } : {}),
    };
  }

  async show(session: string, id: string): Promise<void> {
    const visit = this.find(session, id);
    if (visit) await this.bridge.invoke(visit.device, "browser.show", { tab: visit.tab }, 5000);
  }
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}
