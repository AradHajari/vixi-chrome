import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MAX_FILES, MAX_TOTAL_BYTES, readUploads, uploadRoots } from "../src/mcp/upload";

const setup = () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "vixi-upload-")));
  const root = join(base, "project");
  const outside = join(base, "elsewhere");
  mkdirSync(join(root, ".ssh"), { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(root, "photo.png"), "png");
  writeFileSync(join(root, ".ssh", "id_ed25519"), "secret");
  writeFileSync(join(root, ".env"), "TOKEN=1");
  writeFileSync(join(outside, "notes.txt"), "outside");
  // A link to a folder, as Windows lets nobody make one to a file without being asked.
  symlinkSync(outside, join(root, "link"), "junction");
  return { root, outside };
};

describe("readUploads", () => {
  it("reads a file inside a root with its mime type", () => {
    const { root } = setup();
    const [f] = readUploads([join(root, "photo.png")], [root]);
    expect(f).toEqual({ name: "photo.png", mime: "image/png", data_b64: "cG5n" });
  });

  it("refuses dot-directories, dotfiles, files outside the roots and symlinks that leave them", () => {
    const { root, outside } = setup();
    expect(() => readUploads([join(root, ".ssh", "id_ed25519")], [root])).toThrow(/hidden/);
    expect(() => readUploads([join(root, ".env")], [root])).toThrow(/hidden/);
    expect(() => readUploads([join(outside, "notes.txt")], [root])).toThrow(/outside/);
    expect(() => readUploads([join(root, "link", "notes.txt")], [root])).toThrow(/outside/);
  });

  it("refuses relative paths, folders, missing files, too many files and too much", () => {
    const { root } = setup();
    mkdirSync(join(root, "folder"));
    expect(() => readUploads([join(root, "folder")], [root])).toThrow(/not a file/);
    const half = join(root, "half.bin");
    writeFileSync(half, "");
    truncateSync(half, MAX_TOTAL_BYTES / 2 + 1); // takes no space on the disk
    expect(() => readUploads([half, half], [root])).toThrow(/limited to 50 MB/);
    expect(() => readUploads(["photo.png"], [root])).toThrow(/absolute/);
    expect(() => readUploads([join(root, "missing.png")], [root])).toThrow(/no such file/);
    expect(() =>
      readUploads(
        Array.from({ length: MAX_FILES + 1 }, () => join(root, "photo.png")),
        [root],
      ),
    ).toThrow(/at most/);
  });

  it("takes roots from VIXI_CHROME_UPLOAD_ROOTS when set", () => {
    const { root } = setup();
    expect(uploadRoots({ VIXI_CHROME_UPLOAD_ROOTS: root }, "/")).toEqual([root]);
  });

  it("leaves out a working directory that is or contains the home folder", () => {
    const { root } = setup();
    const home = join(root, "..");
    expect(uploadRoots({}, root, home)).toContain(root);
    expect(uploadRoots({}, home, home)).not.toContain(realpathSync(home));
    expect(uploadRoots({}, "/", home)).not.toContain("/");
    expect(uploadRoots({}, home, root)).not.toContain(realpathSync(home)); // one level above the home folder
  });
});
