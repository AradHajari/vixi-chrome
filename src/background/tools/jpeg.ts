// Width/height from a JPEG's SOF marker (no decoding).

export function base64ToBytes(b64: string, maxBytes = Infinity): Uint8Array {
  const s =
    b64.length > 0 && maxBytes < Infinity
      ? b64.slice(0, Math.ceil((maxBytes * 4) / 3 / 4) * 4)
      : b64;
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function jpegSize(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let i = 2;
  while (i + 9 < bytes.length) {
    if (bytes[i] !== 0xff) {
      i++;
      continue;
    }
    const marker = bytes[i + 1]!;
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      i += 2;
      continue;
    }
    const len = (bytes[i + 2]! << 8) | bytes[i + 3]!;
    // SOF0..SOF15 except DHT (C4), JPG (C8), DAC (CC)
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      const height = (bytes[i + 5]! << 8) | bytes[i + 6]!;
      const width = (bytes[i + 7]! << 8) | bytes[i + 8]!;
      return { width, height };
    }
    i += 2 + len;
  }
  return null;
}

/** JPEG dimensions straight from base64 (only the header is decoded). */
export function jpegSizeB64(b64: string): { width: number; height: number } | null {
  // SOF is usually within the first few KB; fall back to the whole image.
  return jpegSize(base64ToBytes(b64, 64 * 1024)) ?? jpegSize(base64ToBytes(b64));
}

/** PNG dimensions from the IHDR header. */
export function pngSizeB64(b64: string): { width: number; height: number } | null {
  try {
    const bytes = Uint8Array.from(atob(b64.slice(0, 40)), (c) => c.charCodeAt(0));
    if (bytes[0] !== 0x89 || bytes[1] !== 0x50 || bytes[2] !== 0x4e || bytes[3] !== 0x47)
      return null;
    const view = new DataView(bytes.buffer);
    return { width: view.getUint32(16), height: view.getUint32(20) };
  } catch {
    return null;
  }
}
