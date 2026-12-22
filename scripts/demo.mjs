#!/usr/bin/env node
// Records a demo of Vixi for Chrome: a clean, headless Chromium with the extension, paired to a running vixi-chrome
// server as its own browser ("Vixi Demo"), so an agent can drive it without touching anyone's real browser. Every tab is
// recorded from what Chrome draws (DevTools screencast, so the agent cursor and indicator are in the picture). When the
// script stops (Ctrl+C, or `touch <out>/stop`) it writes one video that follows the agent from tab to tab. It is uncut: the
// model's thinking time is in it, and everything plays at one speed. --per-tab also writes a video of each tab.
//
//   node scripts/demo.mjs --server http://127.0.0.1:19989 --code ABCD-1234 [--out demo-out] [--label "Vixi Demo"]
//                         [--speed 8] [--gif] [--per-tab] [--title "What the agent was asked"]
//
// The code comes from chrome_connect on that server. Needs ffmpeg on PATH. Agents target the demo browser with
// deviceId: "<label>" on every call (or make it the default with chrome_set_default while recording).
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { chromium } from "playwright";

const { values: opt } = parseArgs({
  options: {
    server: { type: "string" },
    code: { type: "string" },
    out: { type: "string", default: "demo-out" },
    label: { type: "string", default: "Vixi Demo" },
    width: { type: "string", default: "1440" },
    height: { type: "string", default: "900" },
    fps: { type: "string", default: "30" },
    speed: { type: "string", default: "8" },
    gif: { type: "boolean", default: false },
    "per-tab": { type: "boolean", default: false },
    title: { type: "string" },
  },
});
if (!opt.server || !opt.code) {
  console.error(
    "usage: node scripts/demo.mjs --server <url> --code <pairing code> [--out dir] [--label name]",
  );
  process.exit(2);
}
const root = fileURLToPath(new URL("..", import.meta.url));
const out = resolve(opt.out);
const viewport = { width: Number(opt.width), height: Number(opt.height) };
const fps = Number(opt.fps);
const speed = Number(opt.speed);
mkdirSync(out, { recursive: true });
rmSync(join(out, "stop"), { force: true });

const work = mkdtempSync(join(tmpdir(), "vixi-demo-"));
const dist = join(work, "dist");
execFileSync(process.execPath, [join(root, "scripts/build.mjs"), `--outdir=${dist}`], {
  stdio: "ignore",
});
const ctx = await chromium.launchPersistentContext(join(work, "profile"), {
  channel: "chromium",
  headless: true,
  viewport,
  deviceScaleFactor: 1,
  args: [
    `--disable-extensions-except=${dist}`,
    `--load-extension=${dist}`,
    // Without this, Chrome's 56px debugger infobar shrinks the compositor below Playwright's
    // overridden viewport and clips the bottom of every screencast frame.
    "--silent-debugger-extension-api",
  ],
});
const worker = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent("serviceworker"));
const extOrigin = `chrome-extension://${new URL(worker.url()).host}`;

// ------------------------------------------------------------------ recording: every tab, from what Chrome draws
const recordings = [];
async function record(page) {
  const frames = join(work, `tab-${recordings.length}`);
  mkdirSync(frames);
  const rec = { page, frames, shots: [], url: "", title: "", last: "" };
  recordings.push(rec);
  page.on("dialog", () => undefined); // Playwright dismisses a page's prompts itself unless someone listens
  const cdp = await ctx.newCDPSession(page).catch(() => null);
  if (!cdp) return;
  cdp.on("Page.screencastFrame", (f) => {
    void cdp.send("Page.screencastFrameAck", { sessionId: f.sessionId }).catch(() => undefined);
    // Some pages repaint all the time with nothing changing: keep only frames that differ.
    if (f.data === rec.last) return;
    rec.last = f.data;
    // More pictures than the video can show would only fill the disk: a newer one then replaces the last. It is never
    // simply dropped, or the video would miss how things ended up before a pause.
    const t = Date.now() / 1000;
    if (rec.shots.length > 1 && t - rec.shots.at(-2).t < speed / fps) rec.shots.pop();
    const file = join(frames, `${String(rec.shots.length).padStart(6, "0")}.jpg`);
    writeFileSync(file, Buffer.from(f.data, "base64"));
    rec.shots.push({ file, t, rec });
    rec.url = page.url();
  });
  await cdp
    .send("Page.startScreencast", {
      format: "jpeg",
      quality: 90,
      maxWidth: viewport.width,
      maxHeight: viewport.height,
    })
    .catch(() => undefined);
}

// ------------------------------------------------------------------ pairing, under its own name
const setup = await ctx.newPage(); // not recorded: only the tabs opened from here on are
ctx.on("page", (p) => void record(p));
await setup.goto(`${extOrigin}/popup.html`);
await setup.evaluate(async (label) => {
  await chrome.storage.local.set({ settings: { deviceName: label } });
  await chrome.runtime.sendMessage({ type: "settingsChanged" });
}, opt.label);
const status = await setup.evaluate(
  ([server, code]) => chrome.runtime.sendMessage({ type: "pair", server, code }),
  [opt.server, opt.code],
);
// The extension's status names the tab each tool call works in: the timelapse follows it (pages repaint on their own,
// so "the tab that changed last" would flick between them). The setup page stays open to ask.
const focus = [];
// A tab whose page hangs never answers, and must not stop the others from being followed.
const soon = (answer, otherwise) =>
  Promise.race([answer, new Promise((r) => setTimeout(r, 500, otherwise))]).catch(() => otherwise);
let polling = false;
const follow = setInterval(async () => {
  if (polling) return;
  polling = true;
  await poll().finally(() => (polling = false));
}, 250);
async function poll() {
  const st = await setup
    .evaluate(() => chrome.runtime.sendMessage({ type: "status" }))
    .catch(() => null);
  const title = st?.activity?.tabTitle;
  if (!title) return;
  await Promise.all(
    recordings.map(async (rec) => (rec.title = await soon(rec.page.title(), rec.title))),
  );
  // Two tabs can have the same title: the one that drew last is the one something happens in.
  const drew = (rec) => rec.shots.at(-1)?.t ?? 0;
  const rec = recordings
    .filter((r) => r.title === title && !r.page.isClosed())
    .reduce((a, b) => (a && drew(a) >= drew(b) ? a : b), undefined);
  if (!rec || focus.at(-1)?.rec === rec) return;
  focus.push({ t: Date.now() / 1000, rec });
  // As if someone watched the agent: the tab it works in is the selected one, so Vixi shows its cursor there.
  await soon(rec.page.bringToFront());
}
if (status?.error) {
  console.error(`pairing failed: ${status.error}`);
  await ctx.close();
  process.exit(1);
}
console.log(
  `paired as "${opt.label}"; recording to ${out} (Ctrl+C or touch ${join(out, "stop")} to finish)`,
);

// ------------------------------------------------------------------ stop and encode
let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  await new Promise((r) => setTimeout(r, 500)); // the last frames
  clearInterval(follow);
  const times = recordings.flatMap((rec) => rec.shots.map((s) => s.t)).sort((a, b) => a - b);
  const seconds = times.length ? times.at(-1) - times[0] : 0;
  const card = opt.title ? await titleCard(opt.title, seconds).catch(() => null) : null;
  await ctx.close().catch(() => undefined);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const shown = recordings.filter(
    (rec) => rec.shots.length >= 2 && !/^chrome-extension:|^about:blank/.test(rec.url),
  );
  // The timelapse: every tab's frames in time order, so the picture follows whichever tab the agent is working in.
  const all = director(shown);
  if (all.length >= 2) {
    const clip = all.map((s, k) => ({
      file: s.file,
      d: ((all[k + 1]?.t ?? s.t + 1) - s.t) / speed,
    }));
    if (card) clip.unshift({ file: card, d: 3 });
    const file = join(out, `${stamp}-timelapse.mp4`);
    if (encode(clip, file) && opt.gif) {
      const gif = file.replace(/\.mp4$/, ".gif");
      const r = spawnSync(
        "ffmpeg",
        [
          "-loglevel",
          "error",
          "-y",
          "-i",
          file,
          "-filter_complex",
          "fps=12,scale=960:-1:flags=lanczos,split[a][b];[a]palettegen=stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=4",
          gif,
        ],
        { stdio: "inherit" },
      );
      if (r.status === 0) console.log(`wrote ${gif}`);
    }
  }
  for (const rec of opt["per-tab"] ? shown : []) {
    // Frames come when the page changes: each one lasts until the next (the last one, a second).
    const clip = rec.shots.map((s, k) => ({
      file: s.file,
      d: (rec.shots[k + 1]?.t ?? s.t + 1) - s.t,
    }));
    encode(clip, join(out, `${stamp}-${recordings.indexOf(rec)}-${hostOf(rec.url)}.mp4`));
  }
  rmSync(work, { recursive: true, force: true });
  process.exit(0);
}
// What the timelapse shows: the tab the agent works in (the first tab with frames until a call names one). When the
// focus moves, the new tab's latest picture comes in at that moment.
function director(shown) {
  const events = [
    ...shown.flatMap((rec) => rec.shots.map((s) => ({ t: s.t, shot: s }))),
    ...focus.filter((f) => shown.includes(f.rec)).map((f) => ({ t: f.t, to: f.rec })),
  ].sort((a, b) => a.t - b.t);
  const latest = new Map();
  let cur = events.find((e) => e.shot)?.shot.rec;
  const out = [];
  for (const e of events) {
    if (e.shot) {
      latest.set(e.shot.rec, e.shot);
      if (e.shot.rec === cur) out.push(e.shot);
    } else if (e.to !== cur) {
      cur = e.to;
      const s = latest.get(cur);
      if (s) out.push({ ...s, t: e.t });
    }
  }
  return out;
}

// An opening card for the timelapse: what the agent was asked, how long it really took and how much it is sped up.
async function titleCard(text, seconds) {
  const page = await ctx.newPage();
  const whole = Math.round(seconds);
  const took = [whole >= 60 && `${Math.floor(whole / 60)} min`, whole % 60 && `${whole % 60} s`]
    .filter(Boolean)
    .join(" ");
  const esc = (t) => t.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]);
  const rate = speed === 1 ? "original speed" : `${speed}× speed`;
  await page.setContent(`<body style="margin:0;height:100vh;display:grid;place-items:center;background:#0f1115;
    color:#f4f4f5;font:500 20px/1.5 -apple-system,system-ui,sans-serif"><div style="max-width:880px;padding:0 48px">
    <div style="display:flex;align-items:center;gap:10px;color:#f87171;font-weight:600;letter-spacing:.02em">
    <span style="width:12px;height:12px;border-radius:50%;background:#ef4444"></span>Vixi for Chrome</div>
    <div style="margin-top:18px;font-size:34px;line-height:1.3;font-weight:600">${esc(text)}</div>
    <div style="margin-top:22px;color:#a1a1aa">${took} of work at ${rate}</div></div></body>`);
  const file = join(work, "title.jpg");
  await page.screenshot({ path: file, type: "jpeg", quality: 95 });
  await page.close();
  return file;
}

function hostOf(url) {
  try {
    return new URL(url).hostname.replace(/[^a-z0-9.-]/gi, "") || "tab";
  } catch {
    return "tab";
  }
}

function encode(clip, file) {
  const listFile = `${file}.txt`;
  const lines = clip.map((c) => `file '${c.file}'\nduration ${Math.max(0.001, c.d).toFixed(4)}`);
  writeFileSync(listFile, `${lines.join("\n")}\nfile '${clip.at(-1).file}'\n`);
  const r = spawnSync(
    "ffmpeg",
    [
      "-loglevel",
      "error",
      "-y",
      "-f",
      "concat",
      "-safe",
      "0",
      "-i",
      listFile,
      "-vf",
      `fps=${fps},scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p`,
      "-c:v",
      "libx264",
      "-preset",
      "fast",
      "-crf",
      "18",
      "-movflags",
      "+faststart",
      file,
    ],
    { stdio: "inherit" },
  );
  rmSync(listFile, { force: true });
  if (r.status === 0) console.log(`wrote ${file}`);
  return r.status === 0;
}

process.on("SIGINT", () => void stop());
process.on("SIGTERM", () => void stop());
setInterval(() => {
  if (existsSync(join(out, "stop"))) void stop();
}, 500);
