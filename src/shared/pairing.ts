export interface PairingInput {
  server: string;
  code: string;
}

export function parsePairingInput(value: string): PairingInput | null {
  const input = value.trim();
  const urlMatch = input.match(/^(https?:\/\/\S+?)(?:\s+([A-Za-z0-9-]{4,32}))?$/i);
  if (urlMatch) {
    try {
      const url = new URL(urlMatch[1]!);
      const code = url.searchParams.get("code") ?? urlMatch[2];
      if (url.searchParams.has("code") || code) return { server: url.origin, code: code ?? "" };
    } catch {
      return null;
    }
  }
  const codeOnly = input.match(/^[A-Za-z0-9]{3,8}-[A-Za-z0-9]{3,8}$/);
  return codeOnly ? { server: "", code: input } : null;
}

export interface PairingDraft {
  serverUrl: string;
  code: string;
}

export const PAIRING_DRAFT_KEY = "pairingDraft";

export async function readPairingDraft(): Promise<PairingDraft> {
  if (typeof chrome === "undefined") return { serverUrl: "", code: "" };
  for (const area of [chrome.storage.session, chrome.storage.local]) {
    try {
      const values = await area.get(PAIRING_DRAFT_KEY);
      const draft = values[PAIRING_DRAFT_KEY] as Partial<PairingDraft> | undefined;
      if (draft) return { serverUrl: draft.serverUrl ?? "", code: draft.code ?? "" };
    } catch {
      // Session storage can be unavailable in some extension contexts.
    }
  }
  return { serverUrl: "", code: "" };
}

export async function writePairingDraft(draft: PairingDraft): Promise<void> {
  if (typeof chrome === "undefined") return;
  for (const area of [chrome.storage.session, chrome.storage.local]) {
    try {
      await area.set({ [PAIRING_DRAFT_KEY]: draft });
      return;
    } catch {
      // Fall back to local storage when session storage is unavailable.
    }
  }
}

export async function clearPairingDraft(): Promise<void> {
  if (typeof chrome === "undefined") return;
  await Promise.all(
    [chrome.storage.session, chrome.storage.local].map(async (area) => {
      try {
        await area.remove(PAIRING_DRAFT_KEY);
      } catch {
        /* unavailable */
      }
    }),
  );
}
