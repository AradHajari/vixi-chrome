// Files chrome_act kind=upload may hand to a web page. A page can ask the model to "upload ~/.ssh/id_ed25519", so reads
// are confined to a few roots, never pass through a dot-directory or dotfile (.ssh, .aws, .env, .git, ...), and are
// size-capped before anything is read.
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, extname, isAbsolute, join, parse, relative, sep } from "node:path";

export const MAX_FILES = 10;
/** The files travel base64-encoded (4/3 larger) in one message: bridge.ts, MAX_RPC_BODY. */
export const MAX_TOTAL_BYTES = 50 * 1024 * 1024;

const MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".csv": "text/csv",
  ".json": "application/json",
  ".zip": "application/zip",
  ".mp4": "video/mp4",
  ".mp3": "audio/mpeg",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
};

export interface UploadFile {
  name: string;
  mime: string;
  data_b64: string;
}

const real = (p: string) => {
  try {
    return realpathSync(p);
  } catch {
    return null;
  }
};

const within = (root: string, file: string) => {
  const rel = relative(root, file);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel) ? rel : null;
};

/**
 * VIXI_CHROME_UPLOAD_ROOTS (path-list) when set; otherwise the working directory, the temp dir and ~/Downloads. A
 * working directory that is or contains the home folder (GUI hosts often start servers there or in /) is left out: it
 * would open every file the user has.
 */
export function uploadRoots(
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
  home = homedir(),
): string[] {
  const configured = (env.VIXI_CHROME_UPLOAD_ROOTS ?? "").split(delimiter).filter(Boolean);
  if (configured.length) return configured.map(real).filter((r): r is string => r != null);
  const dir = real(cwd);
  const homeDir = real(home);
  const broad =
    dir == null ||
    dir === parse(dir).root ||
    dir === homeDir ||
    (homeDir != null && !!within(dir, homeDir));
  return [...(broad ? [] : [dir]), tmpdir(), join(home, "Downloads")]
    .map(real)
    .filter((r): r is string => r != null);
}

/** Reads the files for an upload, or throws an Error whose message is safe to show the model. */
export function readUploads(paths: unknown[], roots: string[]): UploadFile[] {
  if (!paths.length) throw new Error("upload needs paths: absolute paths of local files.");
  if (paths.length > MAX_FILES) throw new Error(`upload takes at most ${MAX_FILES} files.`);
  let left = MAX_TOTAL_BYTES;
  return paths.map((p) => {
    const given = String(p);
    const path = allowed(given, roots);
    const bytes = readFile(given, path, left);
    left -= bytes.length;
    return {
      name: basename(path),
      mime: MIME[extname(path).toLowerCase()] ?? "application/octet-stream",
      data_b64: bytes.toString("base64"),
    };
  });
}

/** The file `given` really is, once it is known to be in one of the folders. */
function allowed(given: string, roots: string[]): string {
  if (!isAbsolute(given)) throw new Error(`${given}: pass an absolute path.`);
  const path = real(given);
  if (!path) throw new Error(`${given}: no such file.`);
  const rel = roots.map((r) => within(r, path)).find((r) => r !== null);
  if (rel == null)
    throw new Error(
      `${given} is outside the folders uploads may come from (${roots.join(", ") || "none"}). Ask the user: they can put a copy in one of these, or name its folder in VIXI_CHROME_UPLOAD_ROOTS.`,
    );
  if (rel.split(sep).some((part) => part.startsWith(".")))
    throw new Error(
      `${given}: hidden files and folders (such as .ssh or .env) are never uploaded.`,
    );
  return path;
}

/** Opened once, then checked and read through that handle: what is at the path may be swapped at any moment. */
function readFile(given: string, path: string, max: number): Buffer {
  const { O_RDONLY, O_NOFOLLOW = 0, O_NONBLOCK = 0 } = constants; // Windows has only the first
  let file: number;
  try {
    file = openSync(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  } catch (e) {
    throw new Error(`${given} cannot be read (${(e as NodeJS.ErrnoException).code ?? "error"}).`);
  }
  try {
    const info = fstatSync(file);
    const { size } = info;
    if (!info.isFile()) throw new Error(`${given} is not a file.`);
    if (size > max)
      throw new Error(`upload is limited to ${MAX_TOTAL_BYTES / 1024 / 1024} MB in total.`);
    const bytes = Buffer.alloc(size);
    let at = 0;
    for (let n = 1; n > 0 && at < size; at += n) n = readSync(file, bytes, at, size - at, at);
    return bytes.subarray(0, at);
  } finally {
    closeSync(file);
  }
}
