// Files chrome_act kind=upload may hand to a web page. A page can ask the model to "upload ~/.ssh/id_ed25519", so reads
// are confined to a few roots, never pass through a dot-directory or dotfile (.ssh, .aws, .env, .git, ...), and are
// size-capped before anything is read.
import { realpathSync, statSync, readFileSync } from "node:fs";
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
  let total = 0;
  const checked = paths.map((p) => {
    const given = String(p);
    if (!isAbsolute(given)) throw new Error(`${given}: pass an absolute path.`);
    let real: string;
    try {
      real = realpathSync(given);
    } catch {
      throw new Error(`${given}: no such file.`);
    }
    const rel = roots.map((r) => within(r, real)).find((r) => r !== null);
    if (rel == null)
      throw new Error(
        `${given} is outside the folders uploads may come from (${roots.join(", ")}). If the user asked for exactly this file, copy it to ${roots[0]} and upload the copy; otherwise ask them.`,
      );
    if (rel.split(sep).some((part) => part.startsWith(".")))
      throw new Error(
        `${given}: hidden files and folders (such as .ssh or .env) are never uploaded.`,
      );
    const st = statSync(real);
    if (!st.isFile()) throw new Error(`${given} is not a file.`);
    total += st.size;
    if (total > MAX_TOTAL_BYTES)
      throw new Error(`upload is limited to ${MAX_TOTAL_BYTES / 1024 / 1024} MB in total.`);
    return real;
  });
  return checked.map((real) => ({
    name: basename(real),
    mime: MIME[extname(real).toLowerCase()] ?? "application/octet-stream",
    data_b64: readFileSync(real).toString("base64"),
  }));
}
