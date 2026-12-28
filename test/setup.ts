import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** The tests keep their temporary files in one folder, and it goes when they are done. */
export default function setup() {
  const dir = mkdtempSync(join(tmpdir(), "vixi-"));
  process.env.TMPDIR = process.env.TMP = process.env.TEMP = dir;
  return () => rmSync(dir, { recursive: true, force: true });
}
