// Service worker entry (MV3, module). Listeners are registered synchronously at top level so Chrome can wake
// the worker for them; the node itself is restored from storage on every start.
import { redactUrl } from "../shared/redact";
import { type Badge, BrowserNode } from "./node";
import { chromeKV } from "./store";
import { CdpManager } from "./tools/cdp";
import { cdpScreenshot, createChromeTools } from "./tools";
import { StreamManager } from "./stream";
import { isBlockedUrl } from "./tools/policy";
import { resetEmulation } from "./tools/devtools";
import { handoffs, heldButtons } from "./tools/extra";
import { recorder } from "./tools/record";
import { AgentTabs, assertScriptable, getTab, useAgentTabs } from "./tools/tabs";
import { GROUP_TITLE, VixiSession } from "./session";
import { detectBrowser } from "./config";
import { setOwnOrigins } from "./tools/policy";
import { createOfferSurface } from "./offer-surface";
import type { Request, Status } from "../shared/types";

const WATCHDOG = "vixi-watchdog";
const local = chromeKV(chrome.storage.local);
const sessionKV = chromeKV(chrome.storage.session);
const cdp = new CdpManager(typeof chrome.debugger !== "undefined" ? chrome.debugger : undefined);
const agentTabs = new AgentTabs(sessionKV);
useAgentTabs(agentTabs);
// Which tabs Vixi is driving right now: the red "Vixi" tab group, the in-page indicator, Stop / Take over.
const vixi = new VixiSession(sessionKV, cdp);
vixi.onRelease = (tabId) => resetEmulation(cdp, tabId);
cdp.onUserCancel = (tabId) => void vixi.stop(tabId, "debugging bar cancelled");
const ua = navigator.userAgent;
const browserName = detectBrowser(ua, navigator as { brave?: unknown });

const BADGE: Record<Badge, { color: string; text: string }> = {
  online: { color: "#22c55e", text: " " },
  busy: { color: "#f59e0b", text: " " },
  paused: { color: "#8a91a1", text: " " },
  off: { color: "#8a91a1", text: " " },
  reconnecting: { color: "#f59e0b", text: " " },
};

function setBadge(b: Badge) {
  const v = BADGE[b];
  if (b === "paused" || b === "off") void vixi.releaseAll(b);
  void chrome.action.setBadgeBackgroundColor({ color: v.color }).catch(() => undefined);
  void chrome.action.setBadgeText({ text: v.text }).catch(() => undefined);
  void chrome.action
    .setTitle({
      title:
        b === "online"
          ? "Vixi AI: connected"
          : b === "busy"
            ? "Vixi is using this browser"
            : b === "paused"
              ? "Vixi AI: paused"
              : b === "reconnecting"
                ? "Vixi AI: reconnecting"
                : "Vixi AI: not connected",
    })
    .catch(() => undefined);
}

// The paired Vixi server's own origin is never driven by a tool (tools/policy.ts): its pages hold the user's session.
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
    if (t.id != null) await chrome.tabs.update(t.id, { active: true });
  },
  closeTab: (tabId) => chrome.tabs.remove(tabId),
});
// True at startup so a window left from before the worker restarted still closes once the offer is gone.
let hadOffer = true;

const tools = createChromeTools({
  cdp,
  agentTabs,
  session: vixi,
  browserName,
  allowEvaluate: async () => (await node.settings()).allowEvaluate,
});

// Live tab streaming (stream.*): independent of tool calls, so "Take over" pauses the agent but not the view.
const streams = new StreamManager({
  cdp,
  notify: (method, params) => node.notify(method, params),
  resolveTab: async (tab) => {
    const t = await getTab(tab);
    assertScriptable(t);
    return t.id!;
  },
  screenshot: (tabId, maxWidth, quality) =>
    cdpScreenshot(
      cdp,
      tabId,
      { fullPage: false, maxWidth, quality, maxB64: 700_000 },
      new AbortController().signal,
    ),
  cursorOf: (tabId) => vixi.lastCursor.get(tabId),
  isPaused: () => node.status.paused,
});
// A dialog that opened during a click left the pill locked (the page was blocked, so it could not be told): unlock once
// the dialog is gone, whoever closed it.
cdp.listen((tabId, method) => {
  if (method === "Page.javascriptDialogClosed") void vixi.lock(tabId, false);
});
chrome.debugger?.onDetach.addListener((source) => {
  if (source.tabId != null) streams.onTabGone(source.tabId, "detached");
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
  tabTitle: async (tab) => (await getTab(tab)).title ?? null,
  onRegistered: () => void sendTabs(),
  methods: streams.methods(),
  onSocketClosed: () => void streams.stopAll("socket_closed"),
  onPaused: () => void streams.stopAll("stopped"),
  version: chrome.runtime.getManifest().version,
  userAgent: ua,
  browser: browserName,
});

// `tabs.update` {tabs} notifications: the server's picture of this browser's tabs (debounced).
async function sendTabs(): Promise<void> {
  const tabs = await chrome.tabs.query({}).catch(() => [] as chrome.tabs.Tab[]);
  const groups = (await chrome.tabGroups?.query({ title: GROUP_TITLE }).catch(() => [])) ?? [];
  const agentGroups = new Set(groups.map((g) => g.id));
  node.notify("tabs.update", {
    tabs: tabs
      .filter((t) => t.id != null)
      .map((t) => ({
        tabId: t.id!,
        title: t.title ?? "",
        url: redactUrl(t.url ?? t.pendingUrl ?? ""),
        active: !!t.active,
        ...(agentGroups.has(t.groupId) ? { agent: true } : {}),
      })),
  });
}
let tabsTimer: ReturnType<typeof setTimeout> | undefined;
const tabsChanged = () => {
  clearTimeout(tabsTimer);
  tabsTimer = setTimeout(() => void sendTabs(), 300);
};
chrome.tabs.onCreated.addListener(tabsChanged);
chrome.tabs.onRemoved.addListener(tabsChanged);
chrome.tabs.onActivated.addListener(tabsChanged);
chrome.tabs.onUpdated.addListener((_id, info) => {
  if (
    info.title !== undefined ||
    info.url !== undefined ||
    info.status === "complete" ||
    info.groupId !== undefined
  )
    tabsChanged();
});

// No tool runs before the paired server's own origin is known to the policy.
const ready = ownOriginsReady.then(() => node.init());

// Re-creating an alarm resets its schedule, so only create the watchdog when it is missing.
const ensureWatchdog = () =>
  chrome.alarms
    .get(WATCHDOG)
    .then((a) => (a ? undefined : chrome.alarms.create(WATCHDOG, { periodInMinutes: 1 })))
    .catch(() => undefined);
void ensureWatchdog();
chrome.alarms.onAlarm.addListener((a) => {
  if (a.name === WATCHDOG) void ready.then(() => node.watchdog()).then(() => vixi.sweep());
});

chrome.runtime.onStartup.addListener(() => {
  void ready.then(() => node.watchdog());
});

// A worker gets no `online` event and its timers stop while the laptop sleeps, so wake-ups come from here: the user coming back
// (idle -> active, also after the screen unlocks), a browser window gaining focus and any tab activity. Each one only nudges
// (throttled inside): reconnect now if there is no socket, ping the one there is.
const wake = () => void ready.then(() => node.nudge()).catch(() => undefined);
try {
  chrome.idle?.setDetectionInterval(15);
  chrome.idle?.onStateChanged.addListener((st) => {
    if (st === "active") wake();
  });
} catch {
  /* no idle API (an old browser): the alarm still covers it */
}
chrome.windows?.onFocusChanged.addListener(wake);
chrome.tabs.onActivated.addListener(wake);
chrome.tabs.onCreated.addListener(wake);
(globalThis as unknown as EventTarget).addEventListener?.("online", wake);

chrome.runtime.onInstalled.addListener((d) => {
  void ensureWatchdog();
  if (d.reason === "install")
    void chrome.tabs.create({ url: chrome.runtime.getURL("options.html?welcome=1") });
});

chrome.tabs.onRemoved.addListener((tabId) => {
  streams.onTabGone(tabId, "tab_closed");
  heldButtons.delete(tabId);
  recorder.clear(tabId);
  cdp.forget(tabId);
  void agentTabs.remove(tabId);
  void vixi.onTabRemoved(tabId);
});

chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (info.url && isBlockedUrl(info.url)) streams.onTabGone(tabId, "stopped"); // never stream Vixi's own pages
  void vixi.onTabUpdated(tabId, info);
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
    void vixi.load().then(() => sendResponse(sender.frameId ? null : vixi.hello(tabId)));
    return true;
  }
  const act = async () => {
    switch (msg.action) {
      case "stop":
        streams.onTabGone(tabId, "stopped"); // Stop also ends any live view of the tab
        return vixi.stop(tabId);
      case "takeover":
        return vixi.takeover(tabId);
      case "handback":
        return vixi.handback(tabId);
      case "dismiss":
        return vixi.dismiss(tabId);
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
    // From content/pair.ts in a page: only that page's own origin can be offered, and the user still has to confirm.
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
  // Everything else (pair, disconnect, pause, …) only from the popup / options page, never from a content script.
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

