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
  if (tab !== undefined && !(chosen && isTabId(tab) && findTabs(chosen, tab).length)) {
    among = online;
    const having = online.filter((d) => findTabs(d, tab).some((t) => t.agent || !isTabId(tab)));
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

/** The tabs that one session has worked in, in one run of a browser: from its start to its end. */
class SessionTabs {
  /** The last one. */
  current: number | undefined;
  private opened: number[] = [];
  private readonly used = new Set<number>();
  /** Higher in the browser that the session worked in later. */
  turn: number;
  /** Those of the runs before. The agent may still go by these numbers, which are other tabs' now. */
  readonly lost: Set<number>;
  run: string | undefined;

  constructor(run: string | undefined, before?: SessionTabs) {
    this.run = run;
    this.turn = before?.turn ?? 0;
    this.lost = new Set(before && [...before.lost, ...before.used]);
  }

  has(tab: string | number): boolean {
    return this.used.has(Number(tab));
  }

  /** What a call without a tab may be about: the last one, then the others that it has opened, from the newest. */
  get own(): number[] {
    const { current, opened } = this;
    const others = opened.filter((tab) => tab !== current).reverse();
    return current === undefined ? others : [current, ...others];
  }

  open(tab: number): void {
    this.opened = [...this.opened.filter((id) => id !== tab), tab];
    this.used.add(tab);
    this.lost.delete(tab);
  }

  use(tab: number, turn: number): void {
    [this.current, this.turn] = [tab, turn];
    this.used.add(tab);
    this.lost.delete(tab);
  }

  forget(tab: number): void {
    this.opened = this.opened.filter((id) => id !== tab);
    this.used.delete(tab);
    if (this.current === tab) this.current = undefined;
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

  /** The session works in a tab. */
  use(sessionId: string, deviceId: string, tab: number): void {
    this.tabs(sessionId, deviceId).use(tab, ++this.turns);
  }

  /** `isAboutTab`: the call works in a tab. Without one it is the session's last. */
  async route(
    { tab, deviceId }: Asked,
    sessionId: string | undefined,
    signal: AbortSignal | undefined,
    isAboutTab = true,
  ): Promise<Route | { error: string }> {
    const { bridge } = this;
    const named = deviceId === undefined ? undefined : findDevice(bridge.devices(), deviceId);
    if (named && "error" in named) return named;
    const isNumber = tab !== undefined && isTabId(tab);
    const isOwn = !!sessionId && isAboutTab && (tab === undefined || isNumber);
    const meant = named?.deviceId ?? (isOwn ? this.homeOf(sessionId, tab) : undefined);
    const asked = { tab: isAboutTab ? tab : undefined, deviceId: meant };
    const { target, isKnown } = await this.settle(asked, signal);
    if (!isKnown && isAboutTab) return { error: JUST_CONNECTED };
    if ("error" in target) return target;
    const isSure = isNumber ? isOwn && this.tabs(sessionId, target.deviceId).has(tab) : !!named;
    const lost =
      isOwn && !isSure
        ? this.startedAgain(sessionId, { tab, deviceId: named?.deviceId })
        : undefined;
    if (lost)
      return {
        error: `no_tab: ${lost.label} has been started again since, and its tabs have other numbers now. Find yours with chrome_tabs (deviceId ${lost.deviceId}), or open it again.`,
      };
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
    let late: string | undefined;
    for (;;) {
      const { defaultDeviceId } = this.store.read();
      // It may have gone just now, and be about to come back: no other is taken for it meanwhile.
      await bridge.waitForReturn(asked.deviceId ?? defaultDeviceId ?? undefined, signal);
      const { target, among } = resolve(bridge.devices(), defaultDeviceId, asked);
      const silent = among.find((d) => !bridge.isReady(d.deviceId))?.deviceId;
      if (silent === undefined || silent === late) return { target, isKnown: silent === undefined };
      const start = Date.now();
      if (!(await bridge.waitForTabs(silent, signal, left))) late = silent;
      left -= Date.now() - start;
    }
  }

  /**
   * The browser with the session's own tab, or with its last one: that need not be the default browser, and may have gone.
   * Then nothing takes its place: another browser's tab of that number is a different one.
   */
  private homeOf(sessionId: string, tab?: string | number): string | undefined {
    return this.byTurn(sessionId).find(([, tabs]) =>
      tab === undefined ? tabs.own.length > 0 : tabs.has(tab),
    )?.[0].deviceId;
  }

  /**
   * The browser with what is meant in an earlier run: a tab of the session's with that number, or without one, what it
   * worked in last. Until the agent has read which tabs that browser has now, it may go by the old numbers.
   */
  private startedAgain(sessionId: string, { tab, deviceId }: Asked): DeviceView | undefined {
    const all = this.byTurn(sessionId).filter(
      ([d]) => deviceId === undefined || d.deviceId === deviceId,
    );
    if (tab !== undefined) return all.find(([, { lost }]) => lost.has(Number(tab)))?.[0];
    const [device, tabs] = all[0] ?? [];
    return tabs?.lost.size && !tabs.own.length ? device : undefined;
  }

  /** The browsers, from the one that the session worked in last. */
  private byTurn(sessionId: string): [DeviceView, SessionTabs][] {
    return this.bridge
      .devices()
      .map((d): [DeviceView, SessionTabs] => [d, this.tabs(sessionId, d.deviceId)])
      .sort(([, a], [, b]) => b.turn - a.turn);
  }
}
