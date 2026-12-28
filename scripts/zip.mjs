// Packs releases into dist-zip/:
//   - vixi-chrome-<version>.zip: Chrome extension (dist/), Firefox/Zen extension (dist-firefox/), and MCP server (dist-mcp/)
//   - vixi-browser-firefox-<version>.zip: Firefox/Zen extension with manifest.json at archive root (for about:debugging / AMO)
//   - SHA256SUMS
// Minimal ZIP writer (deflate via node:zlib) so no extra dependency or `zip` binary is needed.
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateRawSync } from "node:zlib";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const PACKED = [
  "LICENSE",
  "NOTICE",
  "README.md",
  "SECURITY.md",
  "dist",
  "dist-firefox",
  "dist-mcp",
];
const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8"));

const CRC_TABLE = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (buf) => {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};

async function files(path) {
  if (!(await stat(path)).isDirectory()) return [path];
  const entries = (await readdir(path)).sort();
  return (await Promise.all(entries.map((e) => files(join(path, e))))).flat();
}

const DOS_TIME = 0; // 00:00:00
const DOS_DATE = ((2026 - 1980) << 9) | (1 << 5) | 1; // fixed date → reproducible zips

/** A document in the ZIP links to files that are not in it: those are on GitHub. */
function withLinks(document) {
  const at = (kind) => `https://github.com/AradHajari/vixi-chrome/${kind}/v${pkg.version}`;
  return document.replace(
    /\]\((?!https?:|mailto:|#)([^)]+)\)/g,
    (_, file) => `](${at(/\.(gif|png)$/.test(file) ? "raw" : "blob")}/${file})`,
  );
}

async function writeZip(outPath, entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const { archiveName, fsPath } of entries) {
    const name = Buffer.from(archiveName);
    const file = await readFile(fsPath);
    const data = fsPath.endsWith(".md") ? Buffer.from(withLinks(file.toString())) : file;
    const comp = deflateRawSync(data, { level: 9 });
    const useDeflate = comp.length < data.length;
    const body = useDeflate ? comp : data;
    const crc = crc32(data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0, 6);
    lh.writeUInt16LE(useDeflate ? 8 : 0, 8);
    lh.writeUInt16LE(DOS_TIME, 10);
    lh.writeUInt16LE(DOS_DATE, 12);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(body.length, 18);
    lh.writeUInt32LE(data.length, 22);
    lh.writeUInt16LE(name.length, 26);
    lh.writeUInt16LE(0, 28);
    locals.push(lh, name, body);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0, 8);
    ch.writeUInt16LE(useDeflate ? 8 : 0, 10);
    ch.writeUInt16LE(DOS_TIME, 12);
    ch.writeUInt16LE(DOS_DATE, 14);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(body.length, 20);
    ch.writeUInt32LE(data.length, 24);
    ch.writeUInt16LE(name.length, 28);
    ch.writeUInt32LE(0, 30);
    ch.writeUInt32LE(0, 34);
    ch.writeUInt32LE(0, 38);
    ch.writeUInt32LE(offset, 42);
    centrals.push(ch, name);
    offset += lh.length + name.length + body.length;
  }
  const central = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(centrals.length / 2, 8);
  end.writeUInt16LE(centrals.length / 2, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(offset, 16);
  const buf = Buffer.concat([...locals, central, end]);
  await writeFile(outPath, buf);
  const sha256 = createHash("sha256").update(buf).digest("hex");
  console.log(`wrote ${relative(root, outPath)} (${centrals.length / 2} files)`);
  return sha256;
}

const outDir = join(root, "dist-zip");
await mkdir(outDir, { recursive: true });

const bundleFiles = (await Promise.all(PACKED.map((e) => files(join(root, e))))).flat();
const bundleName = `vixi-chrome-${pkg.version}.zip`;
const bundleSha = await writeZip(
  join(outDir, bundleName),
  bundleFiles.map((p) => ({
    archiveName: ["vixi-chrome", ...relative(root, p).split(sep)].join("/"),
    fsPath: p,
  })),
);

const fxRoot = join(root, "dist-firefox");
const fxFiles = await files(fxRoot);
const fxName = `vixi-browser-firefox-${pkg.version}.zip`;
const fxSha = await writeZip(join(outDir, fxName), [
  ...fxFiles.map((p) => ({
    archiveName: relative(fxRoot, p).split(sep).join("/"),
    fsPath: p,
  })),
  ...["LICENSE", "NOTICE"].map((name) => ({ archiveName: name, fsPath: join(root, name) })),
]);

await writeFile(join(outDir, "SHA256SUMS"), `${bundleSha}  ${bundleName}\n${fxSha}  ${fxName}\n`);
console.log(`wrote dist-zip/SHA256SUMS`);
