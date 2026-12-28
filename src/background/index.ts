// Service worker entry (MV3, module). Listeners are registered synchronously at top level so Chrome
// can wake the worker for them; state is restored lazily from chrome.storage on every restart.
import { redactUrl } from "../shared/redact";
import type { Request, Status } from "../shared/types";
import {
  type RuntimeBrowserInfo,
  defaultDeviceName,
  detectBrowser,
  readRuntimeBrowserInfo,
} from "./config";
import { type Badge, BrowserNode } from "./node";
import { createOfferSurface } from "./offer-surface";
import { chromeKV } from "./store";
import { createChromeTools } from "./tools";
import { CdpManager } from "./tools/cdp";
import { handoffs, heldButtons } from "./tools/extra";
import { standing } from "./tools/look";
import { setOwnOrigins } from "./tools/policy";
import { afterDrag, allKnownTabs } from "./tools/tabs";
import { Workspace } from "./workspace";

const WATCHDOG = "vixi-watchdog";
const UPDATED = "filesVersion";
const local = chromeKV(chrome.storage.local);
const sessionKV = chromeKV(chrome.storage.session);
const cdp = new CdpManager(typeof chrome.debugger !== "undefined" ? chrome.debugger : undefined);
const workspace = new Workspace(sessionKV, cdp, Date.now, () => tabsChanged(30));
const ua = navigator.userAgent;
const nav = navigator as { brave?: unknown };
let browserInfo: RuntimeBrowserInfo | undefined;
let browserName = detectBrowser(ua, nav);
const browserInfoReady = readRuntimeBrowserInfo().then((info) => {
  browserInfo = info;
  browserName = detectBrowser(ua, nav, info);
});

const BADGE: Record<Badge, { color: string; text: string }> = {
  online: { color: "#22c55e", text: " " },
  busy: { color: "#f59e0b", text: " " },
  paused: { color: "#8a91a1", text: " " },
  off: { color: "#8a91a1", text: " " },
  reconnecting: { color: "#f59e0b", text: " " },
};

function setBadge(b: Badge) {
  const v = BADGE[b];
  if (b === "paused" || b === "off") void workspace.releaseAll(b);
  void chrome.action.setBadgeBackgroundColor({ color: v.color }).catch(() => undefined);
  void chrome.action.setBadgeText({ text: v.text }).catch(() => undefined);
  void chrome.action
    .setTitle({
      title:
        b === "online"
          ? "Vixi for Chrome: connected"
          : b === "busy"
            ? "Vixi is using this browser"
            : b === "paused"
              ? "Vixi for Chrome: paused"
              : b === "reconnecting"
                ? "Vixi for Chrome: reconnecting"
                : "Vixi for Chrome: not connected",
    })
    .catch(() => undefined);
}

// The paired Vixi server's own origin is never driven by a tool (tools/policy.ts).
async function refreshOwnOrigins(): Promise<void> {
  const st = await chrome.storage.local.get("paired").catch(() => ({}) as Record<string, unknown>);
  setOwnOrigins([(st.paired as { server?: string } | undefined)?.server]);
}
const ownOriginsReady = refreshOwnOrigins();
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && "paired" in changes) void refreshOwnOrigins();
});

let node: BrowserNode;

const offerSurface = createOfferSurface({
  kv: sessionKV,
  openPopup: () => chrome.action.openPopup(),
  url: (path) => chrome.runtime.getURL(path),
  queryTabs: () => chrome.tabs.query({}),
  openWindow: async (url) =>
    (await chrome.windows.create({ url, type: "popup", width: 380, height: 640, focused: true }))
      ?.tabs?.[0],
  focus: async (t) => {
    if (t.windowId != null) await chrome.windows.update(t.windowId, { focused: true });
    if (t.id != null) await afterDrag(() => chrome.tabs.update(t.id!, { active: true }));
  },
  closeTab: (tabId) => afterDrag(() => chrome.tabs.remove(tabId)),
});
let hadOffer = true;

const tools = createChromeTools({
  cdp,
  workspace,
  get browserName() {
    return browserName;
  },
  allowEvaluate: async () => (await node.settings()).allowEvaluate,
});

// Unlock the overlay pill once any blocking JS dialog closes, and drop stale held mouse buttons on detach.
cdp.listen((tabId, method) => {
  if (method === "Page.javascriptDialogClosed") void workspace.lock(tabId, false);
});
cdp.onDetach((tabId) => {
  heldButtons.delete(tabId);
});

node = new BrowserNode({
  local,
  session: sessionKV,
  tools,
  fetch: (...a) => fetch(...a),
  WebSocket,
  setBadge,
  broadcast: (status: Status) => {
    if (status.offer) hadOffer = true;
    else if (hadOffer) {
      hadOffer = false;
      void offerSurface.done();
    }
    chrome.runtime.sendMessage({ type: "statusChanged", status }).catch(() => undefined);
  },
  tabTitle: async (tab) => (await workspace.resolveTab(tab)).title ?? null,
  onRegistered: () => void sendTabs(true),
  version: chrome.runtime.getManifest().version,
  userAgent: ua,
  browser: () => browserName,
  defaultLabel: () => defaultDeviceName(ua, nav, browserInfo),
});

/** Whether Vixi is using the tab, or the user has taken it: for the live preview. */
const workOf = (tab: chrome.tabs.Tab) => {
  const work = standing({ workspace }, tab);
  return work ? { work } : {};
};

/** Chrome counts its tabs anew each time it starts, and forgets this then. */
const browserRun = (async () => {
  const run = (await sessionKV.get<string>("run")) ?? crypto.randomUUID();
  await sessionKV.set("run", run);
  return run;
})();

// `tabs.update` notifications: a snapshot of the open tabs for the daemon, soon after something has changed.
let sentTabs = "";
async function sendTabs(force = false): Promise<void> {
  if (!node.conn?.isOpen) return;
  const run = await browserRun;
  const windows = (await chrome.windows?.getAll().catch(() => undefined)) ?? [];
  const mine = await workspace.ownedIds();
  // Last: of a tab that is closed meanwhile it would look as if Vixi had let go of it, and the user had it.
  const tabs = await allKnownTabs(mine);
  /** Where on the screen a tab is that is the one on top in its window. */
  const boundsOf = (t: chrome.tabs.Tab) => {
    const w = t.active ? windows.find(({ id }) => id === t.windowId) : undefined;
    return w && w.state !== "minimized" ? { bounds: [w.left, w.top, w.width, w.height] } : {};
  };
  const params = {
    run,
    tabs: tabs
      .filter((t) => t.id != null)
      .map((t) => ({
        tabId: t.id!,
        title: t.title ?? "",
        url: redactUrl(t.url ?? t.pendingUrl ?? ""),
        active: !!t.active,
        ...(mine.has(t.id!) ? { agent: true } : {}),
        ...workOf(t),
        ...boundsOf(t),
      })),
  };
  const json = JSON.stringify(params);
  if (!force && json === sentTabs) return;
  sentTabs = json;
  node.notify("tabs.update", params);
}
let tabsTimer: ReturnType<typeof setTimeout> | undefined;
let tabsDue = Infinity;
/** What comes meanwhile goes with it, and puts nothing off: least of all that the user has taken over. */
const tabsChanged = (ms = 300) => {
  const due = Date.now() + ms;
  if (due >= tabsDue) return;
  clearTimeout(tabsTimer);
  tabsDue = due;
  tabsTimer = setTimeout(() => {
    tabsDue = Infinity;
    void sendTabs();
  }, ms);
};

// No tool runs before the paired server's own origin and browser identity are loaded.
const ready = Promise.all([ownOriginsReady, browserInfoReady]).then(() => node.init());

// The shortest Chrome allows (before Chrome 120 it makes a minute of it).
const startWatchdog = () => chrome.alarms.create(WATCHDOG, { periodInMinutes: 0.5 });
void chrome.alarms.get(WATCHDOG).then((a) => (a ? undefined : startWatchdog()));
chrome.alarms.onAlarm.addListener((a) => {
  if (a.name !== WATCHDOG) return;
  void ready
    .then(() => node.watchdog())
    .then(() => workspace.sweep(() => node.isOn))
    .then(restartIfUpdated);
});

/**
 * An unpacked install is updated by replacing its files, and Chrome goes on running the old ones until the extension
 * restarts. Once the files have been another version for two rounds (they are not still being copied) and nothing runs or
 * uses a tab, it restarts by itself, once for each version: should that not bring the new one, doing it again would not either.
 */
async function restartIfUpdated(): Promise<void> {
  const manifest = chrome.runtime.getManifest();
  if (manifest.update_url) return;
  const files = await fetch(chrome.runtime.getURL("manifest.json"), { cache: "no-store" })
    .then((r) => r.json() as Promise<{ version?: unknown }>)
    .catch(() => null);
  if (typeof files?.version !== "string" || files.version === manifest.version) return;
  const seen = await sessionKV.get<string>(UPDATED).catch(() => undefined);
  await sessionKV.set(UPDATED, files.version);
  if (seen !== files.version || workspace.inUse || node.isBusy) return;
  if ((await local.get<string>(UPDATED)) === files.version) return;
  await local.set(UPDATED, files.version);
  chrome.runtime.reload();
}

chrome.runtime.onStartup.addListener(() => {
  void ready.then(() => node.watchdog());
});

// Wake-up fast path after laptop sleep or network switches.
const wake = () => void ready.then(() => node.nudge()).catch(() => undefined);
try {
  chrome.idle?.setDetectionInterval(15);
  chrome.idle?.onStateChanged.addListener((st) => {
    if (st === "active") wake();
  });
} catch {
  /* idle API unavailable */
}
(globalThis as unknown as EventTarget).addEventListener?.("online", wake);

chrome.windows?.onBoundsChanged?.addListener(() => tabsChanged());
chrome.windows?.onFocusChanged.addListener(() => {
  tabsChanged();
  wake();
});

chrome.tabs.onCreated.addListener((tab) => {
  void workspace.onTabCreated(tab);
  tabsChanged();
  wake();
});

chrome.tabs.onActivated.addListener((info) => {
  workspace.onTabActivated(info.tabId, info.windowId);
  tabsChanged();
  wake();
});

chrome.tabs.onRemoved.addListener((tabId) => {
  heldButtons.delete(tabId);
  cdp.forget(tabId);
  void workspace.onTabRemoved(tabId);
  tabsChanged();
});

chrome.tabs.onUpdated.addListener((tabId, info) => {
  void workspace.onTabUpdated(tabId, info);
  if (
    info.title !== undefined ||
    info.url !== undefined ||
    info.status === "complete" ||
    info.groupId !== undefined
  )
    tabsChanged();
});

/** Clean up any legacy global content script registration or orphaned indicators on update. */
async function cleanupOnUpdate() {
  await chrome.scripting
    ?.unregisterContentScripts?.({ ids: ["vixi-overlay"] })
    .catch(() => undefined);
  for (const tab of await chrome.tabs.query({ discarded: false })) {
    if (tab.id == null) continue;
    void chrome.scripting
      .executeScript({
        target: { tabId: tab.id },
        func: () => document.querySelectorAll("[data-vixi-overlay]").forEach((el) => el.remove()),
      })
      .catch(() => undefined);
  }
}

chrome.runtime.onInstalled.addListener((d) => {
  void startWatchdog();
  if (d.reason === "update") void cleanupOnUpdate();
  if (d.reason === "install")
    void chrome.tabs.create({ url: chrome.runtime.getURL("options.html?welcome=1") });
});

/** Messages from the in-page indicator (page/overlay.ts), sent from the tab itself. */
function onOverlayMessage(
  msg: { type: string; action?: string },
  sender: chrome.runtime.MessageSender,
  sendResponse: (r: unknown) => void,
): boolean {
  const tabId = sender.tab?.id;
  if (tabId == null) return false;
  if (msg.type === "vixi:hello") {
    void workspace.load().then(() => sendResponse(sender.frameId ? null : workspace.hello(tabId)));
    return true;
  }
  const act = async () => {
    switch (msg.action) {
      case "stop":
        return workspace.stop(tabId);
      case "takeover":
        return workspace.takeover(tabId);
      case "handback":
        return workspace.handback(tabId);
      case "dismiss":
        return workspace.dismiss(tabId);
      case "handoff-continue":
        return handoffs.get(tabId)?.();
      default:
        return undefined;
    }
  };
  void act().then(
    () => sendResponse({ ok: true }),
    () => sendResponse({ ok: false }),
  );
  return true;
}

chrome.runtime.onMessage.addListener((msg: Request, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id || !msg || typeof msg !== "object") return false;
  if (
    typeof (msg as { type?: unknown }).type === "string" &&
    (msg as { type: string }).type.startsWith("vixi:")
  ) {
    return onOverlayMessage(
      msg as unknown as { type: string; action?: string },
      sender,
      sendResponse,
    );
  }
  if (msg.type === "pairOffer") {
    const origin = sender.origin ?? (sender.url ? new URL(sender.url).origin : "");
    void ready
      .then(() => node.offer(msg, origin))
      .then(
        (offer) => {
          sendResponse({ ok: !!offer });
          if (offer) void offerSurface.show(`${offer.server} ${offer.code}`);
        },
        () => sendResponse({ ok: false }),
      );
    return true;
  }
  if (!sender.url?.startsWith(chrome.runtime.getURL(""))) return false;
  const run = async (): Promise<Status | undefined> => {
    await ready;
    switch (msg.type) {
      case "status":
        return node.getStatus();
      case "pair":
        return node.pair(msg.server, msg.code);
      case "pairLinkOffer": {
        await node.offer({ server: msg.server, code: msg.code }, msg.origin);
        return node.getStatus();
      }
      case "acceptOffer":
        return node.acceptOffer();
      case "dismissOffer":
        return node.dismissOffer();
      case "disconnect":
        return node.disconnect();
      case "setPaused":
        return node.setPaused(!!msg.paused);
      case "settingsChanged":
        return node.settingsChanged();
      case "reconnect":
        return node.reconnect();
      case "testConnection":
        return node.testConnection();
      default:
        return undefined;
    }
  };
  run().then(sendResponse, (e: Error) => sendResponse({ error: e.message }));
  return true;
});
