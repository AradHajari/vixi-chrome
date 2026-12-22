// Paired browsers on disk (~/.vixi/chrome-extension/tokens.json, only token hashes) and the in-memory one-time pairing codes.
import {
  type KeyObject,
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  randomInt,
  randomUUID,
  sign,
  timingSafeEqual,
} from "node:crypto";
import {
  chmodSync,
  linkSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface StoredDevice {
  deviceId: string;
  label: string;
  browser: string;
  pairedAt: string;
  tokenHash: string;
}

interface StoreFile {
  devices: StoredDevice[];
  defaultDeviceId: string | null;
}

export const homeDir = (env: NodeJS.ProcessEnv = process.env): string =>
  env.VIXI_CHROME_HOME || join(homedir(), ".vixi", "chrome-extension");

export const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

const sameText = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

const isDevice = (v: unknown): v is StoredDevice => {
  const d = v as StoredDevice;
  return (
    !!d &&
    typeof d.deviceId === "string" &&
    typeof d.tokenHash === "string" &&
    typeof d.label === "string"
  );
};

/** Re-reads the file on every access: another vixi-chrome process (a second agent session) may have paired a browser. */
export class DeviceStore {
  readonly file: string;
  constructor(readonly dir: string) {
    this.file = join(dir, "tokens.json");
  }

  read(): StoreFile {
    try {
      const raw = JSON.parse(readFileSync(this.file, "utf8")) as Partial<StoreFile>;
      return {
        devices: Array.isArray(raw.devices) ? raw.devices.filter(isDevice) : [],
        defaultDeviceId: typeof raw.defaultDeviceId === "string" ? raw.defaultDeviceId : null,
      };
    } catch {
      return { devices: [], defaultDeviceId: null };
    }
  }

  private write(data: StoreFile) {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    chmodSync(this.dir, 0o700);
    const tmp = `${this.file}.${randomBytes(6).toString("hex")}.tmp`;
    writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    renameSync(tmp, this.file);
  }

  add(input: { label: string; browser: string }, setDefault: boolean) {
    const token = randomBytes(32).toString("base64url");
    const device: StoredDevice = {
      deviceId: randomUUID(),
      label: input.label.slice(0, 120) || "Chrome",
      browser: input.browser.slice(0, 32) || "chrome",
      pairedAt: new Date().toISOString(),
      tokenHash: hashToken(token),
    };
    const data = this.read();
    data.devices.push(device);
    if (setDefault || !data.defaultDeviceId) data.defaultDeviceId = device.deviceId;
    this.write(data);
    return { device, token };
  }

  authenticate(token: string): string | null {
    const hash = hashToken(token);
    let found: string | null = null;
    for (const d of this.read().devices) if (sameText(d.tokenHash, hash)) found = d.deviceId;
    return found;
  }

  update(deviceId: string, patch: Partial<Pick<StoredDevice, "label" | "browser">>) {
    const data = this.read();
    const d = data.devices.find((x) => x.deviceId === deviceId);
    if (!d) return;
    const next = { ...d, ...patch };
    if (next.label === d.label && next.browser === d.browser) return;
    Object.assign(d, next);
    this.write(data);
  }

  /** Forgets a paired browser: its token stops working at once. Returns false when no such browser is paired. */
  remove(deviceId: string): boolean {
    const data = this.read();
    const next = data.devices.filter((d) => d.deviceId !== deviceId);
    if (next.length === data.devices.length) return false;
    this.write({
      devices: next,
      defaultDeviceId: data.defaultDeviceId === deviceId ? null : data.defaultDeviceId,
    });
    return true;
  }

  private identity: KeyObject | null = null;

  /**
   * This server's identity key (P-256), created on first use. The extension pins the public half at pairing and checks a
   * signature over its own nonce before it sends its token, so a process that grabs the port cannot collect the token.
   */
  private serverKey(): KeyObject {
    if (this.identity) return this.identity;
    const file = join(this.dir, "server-key.pem");
    const read = () => createPrivateKey(readFileSync(file, "utf8"));
    try {
      this.identity = read();
      return this.identity;
    } catch (e) {
      // Only a missing key is made anew: rotating on any other error would silently break every pairing.
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const tmp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
    writeFileSync(tmp, privateKey.export({ type: "pkcs8", format: "pem" }), {
      mode: 0o600,
      flag: "wx",
    });
    try {
      // link() never replaces an existing file: if another process made the key first, its key wins and is used here.
      linkSync(tmp, file);
      this.identity = privateKey;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      this.identity = read();
    } finally {
      rmSync(tmp, { force: true });
    }
    return this.identity;
  }

  serverPublicJwk(): JsonWebKey {
    const { kty, crv, x, y } = createPublicKey(this.serverKey()).export({ format: "jwk" });
    return { kty, crv, x, y };
  }

  /** ECDSA P-256 / SHA-256 signature (raw r||s, what WebCrypto verifies) over the extension's nonce and this daemon's port. */
  signServerHello(nonce: string, port: number): string {
    return sign("sha256", Buffer.from(serverHelloText(nonce, port)), {
      key: this.serverKey(),
      dsaEncoding: "ieee-p1363",
    }).toString("base64url");
  }

  setDefault(deviceId: string | null) {
    const data = this.read();
    data.defaultDeviceId = deviceId;
    this.write(data);
  }
}

/** What the server signs to prove who it is (src/background/connection.ts verifies the same text). */
export const serverHelloText = (nonce: string, port: number) =>
  `vixi-chrome server hello ${nonce} port ${port}`;

const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
export const CODE_TTL_MS = 10 * 60_000;
export const MAX_BAD_ATTEMPTS = 10;

export const formatCode = (code: string) => `${code.slice(0, 4)}-${code.slice(4)}`;
export const normalizeCode = (input: string) => input.replace(/[\s-]/g, "").toUpperCase();

interface Pending {
  code: string;
  expiresAt: number;
  setDefault: boolean;
}

/** One-time codes. Ten wrong guesses burn every open code, so guessing needs a fresh chrome_connect each time. */
export class PairingCodes {
  private pending: Pending[] = [];
  private bad = 0;
  constructor(private now: () => number = Date.now) {}

  mint(setDefault = false): { code: string; expiresAt: number } {
    const code = Array.from({ length: 8 }, () => ALPHABET[randomInt(ALPHABET.length)]).join("");
    const expiresAt = this.now() + CODE_TTL_MS;
    this.pending = this.pending.filter((p) => p.expiresAt > this.now());
    this.pending.push({ code, expiresAt, setDefault });
    this.bad = 0;
    return { code: formatCode(code), expiresAt };
  }

  /** Whether a code is open, without spending it: the pair page offers only live codes to the extension. */
  has(input: string): boolean {
    const t = this.now();
    const guess = normalizeCode(input);
    return (
      guess.length === 8 && this.pending.some((p) => p.expiresAt > t && sameText(p.code, guess))
    );
  }

  /** Returns the code's options when it is valid (and spends it), otherwise null. */
  consume(input: string): { setDefault: boolean } | null {
    const t = this.now();
    this.pending = this.pending.filter((p) => p.expiresAt > t);
    const guess = normalizeCode(input);
    let hit: Pending | undefined;
    for (const p of this.pending) if (sameText(p.code, guess.padEnd(8).slice(0, 8))) hit = p;
    if (!hit || guess.length !== 8) {
      if (++this.bad >= MAX_BAD_ATTEMPTS) this.pending = [];
      return null;
    }
    this.pending = this.pending.filter((p) => p !== hit);
    return { setDefault: hit.setDefault };
  }
}
