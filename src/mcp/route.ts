// Which browser a call goes to, and which of its tabs. Every browser numbers its own tabs, and starts again when it is
// started again, so a number alone says little: it counts where the session has worked with it.
import { type Bridge, type DeviceView, TABS_MS } from "./bridge";
import type { DeviceStore } from "./store";

export const CONNECT_HINT =
  "No Chrome is connected. Call chrome_connect and give the user the pairing link it returns.";
export const JUST_CONNECTED = "busy: the browser has only just connected. Try again in a moment.";

/** What a call says about where it is to work: a tab by number, or by a text in its title or address. */
export interface Asked {
  readonly tab?: string | number | undefined;
  readonly deviceId?: string | undefined;
}
/** `tabId`: the tab with that number or text, if it is in the browser's list. */
type Target = { readonly deviceId: string; readonly tabId?: number } | { readonly error: string };

/** Where a call goes, as long as `connection` lasts. */
export interface Route {
  readonly deviceId: string;
  readonly tabId?: number;
  readonly connection: object | undefined;
  /** The browser has said which tabs it has. */
  readonly isKnown: boolean;
  /** It is tried: from now on the number that was given means this tab, also if the call fails. */
  mean(): void;
}

export const askedIn = ({ tab, deviceId }: Record<string, unknown>): Asked => ({
  tab: tab === "" ? undefined : ((tab ?? undefined) as Asked["tab"]),
  deviceId: typeof deviceId === "string" && deviceId ? deviceId : undefined,
});

export const isTabId = (tab: unknown) => /^\d+$/.test(String(tab));

/** The tab with an id, or every one with a text in its URL or title. */
const findTabs = (d: DeviceView, tab: string | number) => {
  if (isTabId(tab)) return d.tabs.filter((t) => String(t.tabId) === String(tab));
  const needle = String(tab).toLowerCase();
  return d.tabs.filter(
    (t) => t.url.toLowerCase().includes(needle) || t.title.toLowerCase().includes(needle),
  );
};

const listed = (devices: DeviceView[]) =>
  devices.map((d) => `${d.label} = ${d.deviceId}`).join(", ");

/** A paired browser by id or label. Of several with one label (an old pairing and its replacement), the one that is online. */
export function findDevice(devices: DeviceView[], name: string): DeviceView | { error: string } {
  const byId = devices.find((d) => d.deviceId === name);
  if (byId) return byId;
  const named = devices.filter((d) => d.label.toLowerCase() === name.toLowerCase());
  const online = named.filter((d) => d.online);
  if (online.length > 1)
    return {
      error: `Several online browsers are named "${name}" (${online.map((d) => d.deviceId).join(", ")}). Pass the deviceId.`,
    };
  return (
    online[0] ??
    named[0] ?? { error: `No paired browser matches "${name}". chrome_status lists them.` }
  );
}

/**
 * What a call means, going by the lists of tabs of the browsers in `among`.
 *
 * A browser that is named is never swapped for another. Otherwise it is the default one, or the only one online. A tab may
 * be in another: one with a text wherever it is, as long as there is only one, and a number that the default browser does
 * not have if an agent works in that tab.
 */
export function resolve(
  devices: DeviceView[],
  defaultDeviceId: string | null,
  { tab, deviceId }: Asked,
): { target: Target; among: DeviceView[] } {
  /** Of several tabs with a text any could be the wrong one, so none is taken. */
  const withTab = (d: DeviceView): Target => {
    const found = tab === undefined ? [] : findTabs(d, tab);
    if (found.length > 1) {
      const ids = found.slice(0, 5).map((t) => t.tabId);
      return {
        error: `Several open tabs match "${tab}" (${ids.join(", ")}). Pass the id of one, from chrome_tabs.`,
      };
    }
    return { deviceId: d.deviceId, ...(found[0] ? { tabId: found[0].tabId } : {}) };
  };
  const failed = (error: string, among: DeviceView[] = []) => ({ target: { error }, among });

  if (deviceId !== undefined) {
    const d = findDevice(devices, deviceId);
    if ("error" in d) return failed(d.error);
    if (d.online) return { target: withTab(d), among: [d] };
    return failed(
      `${d.label} is offline. Ask the user to open that browser, or open a page in another one with chrome_open.`,
    );
  }
  const online = devices.filter((d) => d.online);
  if (!online.length)
    return failed(
      devices.length
        ? "No paired browser is connected. If Chrome is open, it connects by itself within 30 seconds: try again. Otherwise ask the user to open it (or call chrome_connect to pair another)."
        : CONNECT_HINT,
    );
  const chosen =
    online.find((d) => d.deviceId === defaultDeviceId) ??
    (online.length === 1 ? online[0] : undefined);
  let among = chosen ? [chosen] : [];
  const isNumber = tab !== undefined && isTabId(tab);
  if (tab !== undefined && !(isNumber && chosen && findTabs(chosen, tab).length)) {
    among = online;
    const having = online.filter((d) => findTabs(d, tab).some((t) => t.agent || !isNumber));
    if (having.length === 1) return { target: withTab(having[0]!), among };
    if (having.length > 1)
      return failed(
        `Tab "${tab}" matches tabs in several browsers (${listed(having)}). Pass deviceId.`,
        among,
      );
  }
  if (chosen) return { target: withTab(chosen), among };
  return failed(
    `Several browsers are connected (${listed(online)}). Pass deviceId or call chrome_set_default.`,
    among,
  );
}

/** What one session knows of the tabs in one run of a browser, from its start to its end. */
class SessionTabs {
  /** The tab it worked in last. */
  current: number | undefined;
  /** What a call without a tab is about has gone, and not by its doing: it has to say which one it means now. */
  private isAdrift = false;
  private opened: number[] = [];
  /** Every number that the agent may go by, with how recent it is. One that it has only read counts less than any it used. */
  private readonly known = new Map<number, number>();
  /** Those of the runs before, which are other tabs' now. */
  private readonly lost: Map<number, number>;
  /** Higher in the browser that the session worked in later. */
  private turn: number;
  run: string | undefined;

  constructor(run: string | undefined, before?: SessionTabs) {
    this.run = run;
    this.turn = before?.turn ?? 0;
    this.lost = new Map(before && [...before.lost, ...before.known]);
  }

  /** Its own tabs, first the one that a call without a tab is about: the last, or if it has closed that, the one before. */
  get own(): number[] {
    const { current, opened, isAdrift } = this;
    if (isAdrift) return [];
    const others = opened.filter((tab) => tab !== current).reverse();
    return current === undefined ? others : [current, ...others];
  }

  /** How recent what is meant is here, now or in a run before. Without a tab that is the session's last one. */
  rank(tab: string | number | undefined): number | undefined {
    if (tab !== undefined) return this.known.get(Number(tab)) ?? this.lost.get(Number(tab));
    return this.own.length || this.isAdrift || this.lost.size ? this.turn : undefined;
  }

  /** Whether what is meant was in a run before. The agent has to read which tabs there are now. */
  isLost(tab: string | number | undefined): boolean {
    if (tab === undefined)
      return (
        this.lost.size > 0 && (!this.own.length || [...this.lost.values()].includes(this.turn))
      );
    return !this.known.has(Number(tab)) && this.lost.has(Number(tab));
  }

  open(tab: number, turn: number): void {
    this.opened = [...this.opened.filter((id) => id !== tab), tab];
    this.know(tab, turn);
  }

  use(tab: number, turn: number): void {
    // It may be known only now that it was opened, and another one later.
    if (turn >= this.turn) [this.current, this.turn, this.isAdrift] = [tab, turn, false];
    this.know(tab, turn);
  }

  know(tab: number, rank: number): void {
    this.known.set(tab, rank);
    this.lost.delete(tab);
  }

  /** The agent has read which tabs there are. */
  read(tabs: number[], turn: number): void {
    this.lost.clear();
    for (const tab of tabs) if ((this.known.get(tab) ?? -1) < 0) this.know(tab, -1 / turn);
  }

  /** The session has closed it. */
  forget(tab: number): void {
    this.opened = this.opened.filter((id) => id !== tab);
    this.known.delete(tab);
    if (this.current === tab) this.current = undefined;
  }

  /** It was not there. Its number still means that one: another browser may have a tab with the same. */
  miss(tab: number): void {
    this.isAdrift ||= this.own[0] === tab;
    this.opened = this.opened.filter((id) => id !== tab);
    if (this.current === tab) this.current = undefined;
  }

  /** The browser said this number, and nobody can tell in which run. Meanwhile it is no other browser's either. */
  lose(tab: number, turn: number): void {
    this.forget(tab);
    this.lost.set(tab, turn);
    this.turn = turn;
  }
}

const MAX_SESSIONS = 64;

/** Remembers the tabs of every MCP session, so that agents who work at the same time stay out of each other's way. */
export class Router {
  private readonly bridge: Bridge;
  private readonly store: Pick<DeviceStore, "read">;
  private readonly sessions = new Map<string, Map<string, SessionTabs>>();
  private turns = 0;

  constructor(bridge: Bridge, store: Pick<DeviceStore, "read">) {
    this.bridge = bridge;
    this.store = store;
  }

  tabs(sessionId: string, deviceId: string): SessionTabs {
    const byDevice = this.sessions.get(sessionId) ?? new Map<string, SessionTabs>();
    // The session that was used last is the last to be forgotten.
    this.sessions.delete(sessionId);
    this.sessions.set(sessionId, byDevice);
    if (this.sessions.size > MAX_SESSIONS) this.sessions.delete(this.sessions.keys().next().value!);
    const run = this.bridge.run(deviceId);
    let tabs = byDevice.get(deviceId);
    if (!tabs || (run && tabs.run && tabs.run !== run)) {
      tabs = new SessionTabs(run, tabs);
      byDevice.set(deviceId, tabs);
    }
    tabs.run ??= run;
    return tabs;
  }

  /** For what happens now: higher than for anything before. */
  next(): number {
    return ++this.turns;
  }

  /** `kind`: whether the call works in a tab, the session's last if none is given, or lists them, or opens one. */
  async route(
    { tab, deviceId }: Asked,
    sessionId: string | undefined,
    signal: AbortSignal | undefined,
    kind: "tab" | "list" | "open" = "tab",
  ): Promise<Route | { error: string }> {
    const { bridge } = this;
    const isAboutTab = kind === "tab";
    const named = deviceId === undefined ? undefined : findDevice(bridge.devices(), deviceId);
    if (named && "error" in named) return named;
    const isNumber = tab !== undefined && isTabId(tab);
    const isOwn = !!sessionId && isAboutTab && (tab === undefined || isNumber);
    const meant = named?.deviceId ?? (isOwn ? this.homeOf(sessionId, tab) : undefined);
    const asked = { tab: isAboutTab ? tab : undefined, deviceId: meant };
    const { target, isKnown } = await this.settle(asked, signal);
    if (!isKnown && kind !== "open") return { error: JUST_CONNECTED };
    if ("error" in target) return target;
    const its = isOwn ? this.tabs(sessionId, target.deviceId) : undefined;
    if (its?.isLost(tab)) {
      const { label } = bridge.devices().find((d) => d.deviceId === target.deviceId)!;
      return {
        error: `no_tab: ${label} has been started again since, and its tabs have other numbers now. Find yours with chrome_tabs (deviceId ${target.deviceId}), or open it again.`,
      };
    }
    if (asked.tab !== undefined && target.tabId === undefined && !isNumber)
      return { error: `No open tab matches "${tab}". Pass its id from chrome_tabs.` };
    // A number that is in no list may be that of a tab which has only just been opened.
    const tabId = target.tabId ?? (isNumber ? Number(tab) : undefined);
    const connection = bridge.connection(target.deviceId);
    return {
      deviceId: target.deviceId,
      ...(tabId === undefined ? {} : { tabId }),
      connection,
      isKnown,
      mean: () => {
        if (tabId !== undefined) its?.know(tabId, this.next());
      },
    };
  }

  /**
   * What is meant, once every browser that it may be in has said which tabs it has. `isKnown`: none of them was silent.
   * Browsers may come and go meanwhile, so after each wait all of it is looked at again.
   */
  private async settle(
    asked: Asked,
    signal: AbortSignal | undefined,
  ): Promise<{ target: Target; isKnown: boolean }> {
    const { bridge } = this;
    let left = TABS_MS;
    /** The connection of one that was silent for that long. */
    let late: object | undefined;
    for (;;) {
      const { defaultDeviceId } = this.store.read();
      // It may have gone just now, and be about to come back: no other is taken for it meanwhile.
      await bridge.waitForReturn(asked.deviceId ?? defaultDeviceId ?? undefined, signal);
      const { target, among } = resolve(bridge.devices(), defaultDeviceId, asked);
      const silent = among.find((d) => !bridge.isReady(d.deviceId))?.deviceId;
      const connection = silent === undefined ? undefined : bridge.connection(silent);
      if (silent === undefined || connection === late)
        return { target, isKnown: silent === undefined };
      const start = Date.now();
      if (!(await bridge.waitForTabs(silent, signal, left))) late = connection;
      left -= Date.now() - start;
    }
  }

  /**
   * The browser in which the session last had to do with a tab of that number, or without one, in which it worked last. That
   * need not be the default browser, and it may have gone or been started again. Still nothing takes its place: another
   * browser's tab of that number is a different one.
   */
  private homeOf(sessionId: string, tab?: string | number): string | undefined {
    let [home, best]: [string | undefined, number] = [undefined, -Infinity];
    for (const { deviceId } of this.bridge.devices()) {
      const rank = this.tabs(sessionId, deviceId).rank(tab);
      if (rank !== undefined && rank > best) [home, best] = [deviceId, rank];
    }
    return home;
  }
}
