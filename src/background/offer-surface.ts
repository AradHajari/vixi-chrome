// Where a one-click pairing offer is shown: the toolbar popup when Chrome lets us open it, otherwise one compact popup
// window. A /pair page reloads and re-offers the same code, so a repeat of the offer on screen opens nothing new, and the
// window we opened closes once the offer is gone (paired, dismissed or expired).
import type { KV } from "./store";

export interface SurfaceTab {
  id?: number;
  windowId?: number;
  url?: string;
}

export interface OfferSurfaceDeps {
  kv: KV;
  openPopup: () => Promise<void>;
  /** chrome.runtime.getURL */
  url: (path: string) => string;
  queryTabs: () => Promise<SurfaceTab[]>;
  /** Opens popup.html in a small popup window and returns its tab. */
  openWindow: (url: string) => Promise<SurfaceTab | undefined>;
  focus: (tab: SurfaceTab) => Promise<void>;
  closeTab: (tabId: number) => Promise<void>;
  now?: () => number;
}

const OPENED_KEY = "offerSurfaceTab";
/** The same offer within this window is the page reloading, not a new request. */
const REPEAT_MS = 60_000;

export function createOfferSurface(d: OfferSurfaceDeps) {
  const now = d.now ?? Date.now;
  let last: { key: string; at: number } | null = null;
  let showing: Promise<void> | null = null;

  const ownPanes = async () => {
    const popup = d.url("popup.html");
    const offerPage = d.url("options.html#offer");
    return (await d.queryTabs().catch(() => [] as SurfaceTab[])).filter(
      (t) => t.id != null && !!t.url && (t.url.startsWith(popup) || t.url === offerPage),
    );
  };

  const fallback = async () => {
    const existing = await ownPanes();
    const opened = await d.kv.get<number>(OPENED_KEY).catch(() => undefined);
    const reuse = existing.find((t) => t.id === opened) ?? existing[0];
    if (reuse) return d.focus(reuse).catch(() => undefined);
    const tab = await d.openWindow(d.url("popup.html")).catch(() => undefined);
    if (tab?.id != null) await d.kv.set(OPENED_KEY, tab.id).catch(() => undefined);
  };

  return {
    /** Shows the offer `key` (server + code); repeats of the one just shown are ignored. */
    show(key: string): Promise<void> {
      if (showing) return showing;
      if (last && last.key === key && now() - last.at < REPEAT_MS) return Promise.resolve();
      last = { key, at: now() };
      showing = d
        .openPopup()
        .catch(fallback)
        .finally(() => {
          showing = null;
        });
      return showing;
    },
    /** The offer is gone: close the window we opened for it, if any. */
    async done(): Promise<void> {
      last = null;
      const opened = await d.kv.get<number>(OPENED_KEY).catch(() => undefined);
      if (opened == null) return;
      await d.kv.remove(OPENED_KEY).catch(() => undefined);
      await d.closeTab(opened).catch(() => undefined);
    },
  };
}
