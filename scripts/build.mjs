// Builds the unpacked extension into dist/ (load it from chrome://extensions → "Load unpacked").
//   node scripts/build.mjs            production build
//   node scripts/build.mjs --watch    rebuild on change
//   --outdir=<dir>                    build somewhere other than dist/ (tests)
import { copyFile, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";
import { ICON_SIZES, drawIcon } from "./icons.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const targetArg = process.argv.find((a) => a.startsWith("--target="));
const target = targetArg ? targetArg.slice("--target=".length) : "chrome";
if (target !== "chrome" && target !== "firefox") {
  throw new Error(`Unsupported build target: ${target} (expected chrome or firefox)`);
}
const outArg = process.argv.find((a) => a.startsWith("--outdir="));
const dist = outArg
  ? resolve(outArg.slice("--outdir=".length))
  : join(root, target === "firefox" ? "dist-firefox" : "dist");
const watch = process.argv.includes("--watch");
const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8"));

/** Copied as they are, not bundled: `--watch` has to be told about them. */
const STATIC = [
  "src/manifest.json",
  "src/page/agent.js",
  "src/popup/popup.html",
  "src/options/options.html",
  "src/shared/ui.css",
].map((f) => join(root, f));

async function statics() {
  await mkdir(join(dist, "page"), { recursive: true });
  await mkdir(join(dist, "icons"), { recursive: true });
  const manifest = JSON.parse(await readFile(join(root, "src/manifest.json"), "utf8"));
  manifest.version = pkg.version;
  if (target === "firefox") {
    manifest.name = "Vixi Browser";
    delete manifest.minimum_chrome_version;
    manifest.permissions = manifest.permissions.filter((p) => p !== "debugger");
    manifest.background = { scripts: ["background.js"], type: "module" };
    // Gecko MV3 defaults to `upgrade-insecure-requests`, which rewrites ws://127.0.0.1 to wss:// and breaks local pairing.
    manifest.content_security_policy = { extension_pages: "script-src 'self'" };
    manifest.browser_specific_settings = {
      gecko: {
        id: "vixi-browser@tavix.dev",
        strict_min_version: "140.0",
        data_collection_permissions: { required: ["websiteContent", "browsingActivity"] },
      },
    };
  }
  await writeFile(join(dist, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  await copyFile(join(root, "src/page/agent.js"), join(dist, "page/agent.js"));
  await copyFile(join(root, "src/popup/popup.html"), join(dist, "popup.html"));
  await copyFile(join(root, "src/options/options.html"), join(dist, "options.html"));
  await copyFile(join(root, "src/shared/ui.css"), join(dist, "ui.css"));
  // Vixi poses for the popup and options page.
  await mkdir(join(dist, "assets"), { recursive: true });
  for (const f of await readdir(join(root, "src/assets")))
    if (f.endsWith(".webp")) await copyFile(join(root, "src/assets", f), join(dist, "assets", f));
  for (const s of ICON_SIZES) await writeFile(join(dist, `icons/icon-${s}.png`), drawIcon(s));
}

const options = {
  absWorkingDir: root,
  entryPoints: {
    background: "src/background/index.ts",
    popup: "src/popup/popup.ts",
    options: "src/options/options.ts",
  },
  outdir: dist,
  bundle: true,
  format: "esm",
  platform: "browser",
  target: target === "firefox" ? ["firefox128"] : ["chrome116"],
  minify: false,
  sourcemap: watch ? "inline" : false,
  legalComments: "none",
  logLevel: "info",
  define: { "process.env.NODE_ENV": '"production"' },
};

// The in-page indicator is a classic script (injected with chrome.scripting, no module loader in the page).
const overlay = {
  ...options,
  entryPoints: { "page/overlay": "src/page/overlay.ts", "content/pair": "src/content/pair.ts" },
  format: "iife",
};

await rm(dist, { recursive: true, force: true });
await statics();
if (watch) {
  const ctx = await esbuild.context({
    ...options,
    plugins: [
      {
        name: "statics",
        setup(b) {
          b.onLoad({ filter: /src\/background\/index\.ts$/ }, () => ({ watchFiles: STATIC }));
          b.onEnd(statics);
        },
      },
    ],
  });
  await ctx.watch();
  await (await esbuild.context(overlay)).watch();
} else {
  await esbuild.build(options);
  await esbuild.build(overlay);
  console.log(
    `built ${pkg.name}@${pkg.version} (${target}) → ${outArg ? dist : target === "firefox" ? "dist-firefox/" : "dist/"}`,
  );
}
