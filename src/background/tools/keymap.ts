// Key specs ("Enter", "Shift+Tab", "Meta+a") → CDP Input.dispatchKeyEvent parameters.
import { ToolError } from "../dispatcher";

export const MOD = { Alt: 1, Control: 2, Meta: 4, Shift: 8 } as const;

interface KeyDef {
  key: string;
  code: string;
  keyCode: number;
  text?: string;
  location?: number;
}

const NAMED: Record<string, KeyDef> = {
  Enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  Tab: { key: "Tab", code: "Tab", keyCode: 9 },
  Escape: { key: "Escape", code: "Escape", keyCode: 27 },
  Backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
  Delete: { key: "Delete", code: "Delete", keyCode: 46 },
  ArrowUp: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  ArrowDown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  Home: { key: "Home", code: "Home", keyCode: 36 },
  End: { key: "End", code: "End", keyCode: 35 },
  PageUp: { key: "PageUp", code: "PageUp", keyCode: 33 },
  PageDown: { key: "PageDown", code: "PageDown", keyCode: 34 },
  Insert: { key: "Insert", code: "Insert", keyCode: 45 },
  Space: { key: " ", code: "Space", keyCode: 32, text: " " },
  " ": { key: " ", code: "Space", keyCode: 32, text: " " },
  Shift: { key: "Shift", code: "ShiftLeft", keyCode: 16, location: 1 },
  Control: { key: "Control", code: "ControlLeft", keyCode: 17, location: 1 },
  Alt: { key: "Alt", code: "AltLeft", keyCode: 18, location: 1 },
  Meta: { key: "Meta", code: "MetaLeft", keyCode: 91, location: 1 },
};
for (let i = 1; i <= 12; i++) NAMED[`F${i}`] = { key: `F${i}`, code: `F${i}`, keyCode: 111 + i };
const NAMED_LC: Record<string, KeyDef> = Object.fromEntries(
  Object.entries(NAMED).map(([k, v]) => [k.toLowerCase(), v]),
);

const ALIASES: Record<string, string> = {
  esc: "Escape",
  return: "Enter",
  up: "ArrowUp",
  down: "ArrowDown",
  left: "ArrowLeft",
  right: "ArrowRight",
  del: "Delete",
  pgup: "PageUp",
  pgdn: "PageDown",
  space: "Space",
};
const MOD_ALIASES: Record<string, keyof typeof MOD> = {
  alt: "Alt",
  option: "Alt",
  opt: "Alt",
  ctrl: "Control",
  control: "Control",
  meta: "Meta",
  cmd: "Meta",
  command: "Meta",
  super: "Meta",
  win: "Meta",
  shift: "Shift",
};

const PUNCT_CODES: Record<string, [string, number]> = {
  "-": ["Minus", 189],
  "=": ["Equal", 187],
  "[": ["BracketLeft", 219],
  "]": ["BracketRight", 221],
  "\\": ["Backslash", 220],
  ";": ["Semicolon", 186],
  "'": ["Quote", 222],
  ",": ["Comma", 188],
  ".": ["Period", 190],
  "/": ["Slash", 191],
  "`": ["Backquote", 192],
};

/** Editing commands Chrome does not derive from synthetic shortcuts (notably on macOS). */
const COMMANDS: Record<string, string> = {
  a: "selectAll",
  c: "copy",
  x: "cut",
  v: "paste",
  z: "undo",
};

export interface KeyPress {
  modifiers: number;
  down: Record<string, unknown>;
  up: Record<string, unknown>;
}

/** CDP modifier bitmask for ["shift", "ctrl", "alt", "cmd" ...] (click modifiers); unknown names are an `invalid` error. */
export function modMask(list: unknown): number {
  if (list == null) return 0;
  const names = Array.isArray(list)
    ? list
    : typeof list === "string"
      ? list.split(/[+,\s]+/).filter(Boolean)
      : null;
  if (!names)
    throw new ToolError(
      "invalid",
      'modifiers must be a list like ["shift", "cmd"] (shift, ctrl, alt, cmd)',
    );
  let m = 0;
  for (const n of names) {
    const mm = MOD_ALIASES[String(n).trim().toLowerCase()];
    if (!mm)
      throw new ToolError(
        "invalid",
        `unknown modifier ${JSON.stringify(n)} (use shift, ctrl, alt or cmd)`,
      );
    m |= MOD[mm];
  }
  return m;
}

/** The key events that press and release the modifiers in a bitmask, each carrying those already down. */
export function heldKeys(mask: number): KeyPress[] {
  let modifiers = 0;
  return (Object.keys(MOD) as (keyof typeof MOD)[])
    .filter((name) => mask & MOD[name])
    .map((name) => {
      const { up } = parseKey(name);
      const before = modifiers;
      modifiers |= MOD[name];
      return {
        modifiers,
        down: { ...up, type: "rawKeyDown", modifiers },
        up: { ...up, modifiers: before },
      };
    });
}

export function charKey(ch: string): KeyDef {
  if (/^[a-z]$/i.test(ch))
    return {
      key: ch,
      code: `Key${ch.toUpperCase()}`,
      keyCode: ch.toUpperCase().charCodeAt(0),
      text: ch,
    };
  if (/^\d$/.test(ch)) return { key: ch, code: `Digit${ch}`, keyCode: ch.charCodeAt(0), text: ch };
  const p = PUNCT_CODES[ch];
  if (p) return { key: ch, code: p[0], keyCode: p[1], text: ch };
  if (ch === " ") return NAMED[" "]!;
  return { key: ch, code: "", keyCode: 0, text: ch };
}

export function parseKey(spec: string): KeyPress {
  const s = String(spec ?? "");
  if (!s) throw new ToolError("invalid", "key is required");
  const parts = s.length > 1 ? s.split("+") : [s];
  // "Shift++" → ["Shift", "", ""] → key "+"
  let keyName = parts.pop() ?? "";
  if (keyName === "" && s.endsWith("+")) {
    keyName = "+";
    while (parts.length && parts[parts.length - 1] === "") parts.pop();
  }
  let modifiers = 0;
  for (const m of parts) {
    const mm = MOD_ALIASES[m.trim().toLowerCase()];
    if (!mm)
      throw new ToolError(
        "invalid",
        `unknown modifier ${JSON.stringify(m)} in ${JSON.stringify(s)}`,
      );
    modifiers |= MOD[mm];
  }
  const alias = ALIASES[keyName.toLowerCase()];
  let def =
    NAMED[alias ?? keyName] ?? (keyName.length > 1 ? NAMED_LC[keyName.toLowerCase()] : undefined);
  if (!def) {
    if ([...keyName].length !== 1)
      throw new ToolError("invalid", `unknown key ${JSON.stringify(keyName)}`);
    def = charKey(keyName);
  }
  let text = def.text;
  if (text && /^[a-z]$/.test(text) && modifiers & MOD.Shift) text = text.toUpperCase();
  // With Ctrl/Meta/Alt a key is a shortcut, not text.
  if (modifiers & (MOD.Control | MOD.Meta | MOD.Alt)) text = undefined;
  const base = {
    key: text && text.length === 1 && /[a-z]/i.test(text) ? text : def.key,
    code: def.code,
    windowsVirtualKeyCode: def.keyCode,
    nativeVirtualKeyCode: def.keyCode,
    modifiers,
    location: def.location ?? 0,
  };
  const down: Record<string, unknown> = { ...base, type: text ? "keyDown" : "rawKeyDown" };
  if (text) {
    down.text = text;
    down.unmodifiedText = text;
  }
  const k = def.key.toLowerCase();
  const cmd =
    modifiers & (MOD.Control | MOD.Meta) && !(modifiers & MOD.Alt)
      ? modifiers & MOD.Shift
        ? k === "z"
          ? "redo"
          : undefined
        : COMMANDS[k]
      : undefined;
  if (cmd) down.commands = [cmd];
  return { modifiers, down, up: { ...base, type: "keyUp" } };
}
