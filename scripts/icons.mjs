// Toolbar / extensions-page / Web Store icons: the Vixi AI symbol, pre-rendered from the logo geometry by
// docs/brand/tools/build_app_icons.py into apps/browser-extension/icons/ (16 = the red star alone on ink, 32/48 = the
// symbol on an ink tile, 128 = a 96 px tile with the 16 px transparent margin the Chrome Web Store asks for).
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const dir = join(dirname(fileURLToPath(import.meta.url)), "../icons");

export function drawIcon(size) {
  return readFileSync(join(dir, `icon-${size}.png`));
}

export const ICON_SIZES = [16, 32, 48, 128];
