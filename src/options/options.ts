import {
  DEFAULT_SETTINGS,
  type Settings,
  defaultDeviceName,
  readRuntimeBrowserInfo,
} from "../background/config";
import { SETTINGS_KEY } from "../shared/types";
import { renderStatus, send, watchStatus } from "../shared/ui";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

if (new URLSearchParams(location.search).has("welcome")) document.body.classList.add("welcome");

const statusRoot = $("status");
watchStatus((s) => renderStatus(statusRoot, s, { compact: true }));

const name = $<HTMLInputElement>("device-name");
const evalToggle = $<HTMLInputElement>("allow-evaluate");
const saved = $("saved");

async function load(): Promise<Settings> {
  const r = await chrome.storage.local.get(SETTINGS_KEY);
  return { ...DEFAULT_SETTINGS, ...((r[SETTINGS_KEY] as Partial<Settings>) ?? {}) };
}

let timer: ReturnType<typeof setTimeout> | undefined;
async function save() {
  const next: Settings = {
    ...(await load()),
    deviceName: name.value.trim().slice(0, 80),
    allowEvaluate: evalToggle.checked,
  };
  await chrome.storage.local.set({ [SETTINGS_KEY]: next });
  await send({ type: "settingsChanged" });
  saved.textContent = "Saved";
  clearTimeout(timer);
  timer = setTimeout(() => (saved.textContent = ""), 1500);
}

void Promise.all([load(), readRuntimeBrowserInfo()]).then(([s, info]) => {
  name.value =
    s.deviceName || defaultDeviceName(navigator.userAgent, navigator as { brave?: unknown }, info);
  evalToggle.checked = s.allowEvaluate;
});
name.addEventListener("change", () => void save());
evalToggle.addEventListener("change", () => void save());
